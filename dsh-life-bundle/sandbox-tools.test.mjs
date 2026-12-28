import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import {
  TOOL_NAMES,
  IDENTITY_PROPOSE_TOOL,
  apply,
  createSandboxTools,
  getSharedWriter,
  listDueReminders,
  openSharedSandboxStore,
  registerSandboxTools,
  revokeSandboxItem,
} from './sandbox-tools.js'

function makeStore(subjectId = 'subject-1') {
  const store = new LifeStore(':memory:')
  store.addSubject(subjectId, 'test subject')
  store.ensureGenesis({
    subjectId,
    createdBy: 'owner',
    host: 'dsh',
    initialPermissions: { local: true, externalTools: false },
  })
  store.ensureLifecycle(subjectId)
  return store
}

function toolFor(tool, store, subjectId) {
  return createSandboxTools({ store, subjectId }).find((definition) => definition.name === tool)
}

async function run(tool, store, subjectId, args) {
  return toolFor(tool, store, subjectId).execute(args, { signal: new AbortController().signal })
}

test('registers life_note, life_todo, life_reminder and life_identity_propose on ctx.tools', () => {
  const store = makeStore()
  const registered = []
  const definitions = apply(
    { tools: { register(tool) { registered.push(tool); return () => {} } } },
    { store, subjectId: 'subject-1' },
  )
  const allTools = [...TOOL_NAMES, IDENTITY_PROPOSE_TOOL]
  assert.deepEqual(registered.map((tool) => tool.name), allTools)
  assert.deepEqual(definitions.map((tool) => tool.name), allTools)
  for (const definition of definitions) {
    assert.equal(definition.host, 'independent')
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
    assert.equal(definition.output.schema.type, 'object')
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(typeof definition.execute, 'function')
    assert.match(definition.description, /local/)
    if (definition.name === IDENTITY_PROPOSE_TOOL) {
      assert.equal(Object.hasOwn(definition.parameters.properties, 'action'), false, 'identity tool has no action param')
      continue
    }
    assert.deepEqual(definition.parameters.required, ['action'])
  }
  assert.deepEqual(
    registerSandboxTools({ tools: { register() {} } }, { store, subjectId: 'subject-1' }).map((tool) => tool.name),
    allTools,
  )
  assert.throws(
    () => registerSandboxTools({}, { store, subjectId: 'subject-1' }),
    /requires the DSH tools registry/,
  )
  store.close()
})

test('sandbox-tools.js has no network, filesystem, process or eval access', () => {
  const source = readFileSync(new URL('./sandbox-tools.js', import.meta.url), 'utf8')
  for (const forbidden of [
    'fetch(', 'node:http', 'node:https', 'node:net', 'node:tls', 'node:dns',
    'child_process', 'XMLHttpRequest', 'WebSocket', 'node:fs', 'eval(', 'Function(',
  ]) {
    assert.equal(source.includes(forbidden), false, `sandbox-tools.js must not contain ${forbidden}`)
  }
  assert.match(source, /from 'node:crypto'/)
  assert.match(source, /from '\.\.\/life-core\/index\.mjs'/)
})

test('life_note create/list/revoke keeps a visible revoked marker and audits subject and epoch', async () => {
  const store = makeStore('s1')
  const created = await run('life_note', store, 's1', { action: 'create', content: '  buy tea  ' })
  assert.equal(created.ok, true)
  assert.equal(created.subjectId, 's1')
  assert.equal(created.epoch, 1)
  assert.equal(created.item.kind, 'note')
  assert.equal(created.item.content, 'buy tea')
  assert.equal(created.item.status, 'active')
  assert.equal(created.item.epoch, 1)
  assert.match(created.item.id, /^sandbox:1:/)

  const listed = await run('life_note', store, 's1', { action: 'list' })
  assert.equal(listed.ok, true)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.total, 1)
  assert.equal(listed.truncated, false)

  const revoked = await run('life_note', store, 's1', { action: 'revoke', id: created.item.id, reason: 'user asked' })
  assert.equal(revoked.ok, true)
  assert.equal(revoked.item.status, 'revoked')

  const all = await run('life_note', store, 's1', { action: 'list' })
  assert.equal(all.items.length, 1)
  assert.equal(all.items[0].status, 'revoked')
  const active = await run('life_note', store, 's1', { action: 'list', status: 'active' })
  assert.equal(active.items.length, 0)
  assert.equal(store.listSandboxItems('s1').length, 1, 'revocation must not delete the row')

  const audits = store.exportAudit('s1', 100)
  const createdAudit = audits.find((entry) => entry.event === 'sandbox_tool_created')
  assert.equal(createdAudit.payload.subjectId, 's1')
  assert.equal(createdAudit.payload.epoch, 1)
  assert.equal(createdAudit.payload.contentLength, 7)
  assert.equal(createdAudit.payload.contentHash.length, 24)
  assert.equal(createdAudit.payload.content, undefined, 'audit must not store the raw content')
  const revokedAudit = audits.find((entry) => entry.event === 'sandbox_item_revoked')
  assert.equal(revokedAudit.payload.by, 'model')
  assert.equal(revokedAudit.payload.previousStatus, 'active')
  assert.equal(revokedAudit.payload.epoch, 1)
  assert.equal(revokedAudit.payload.itemEpoch, 1)
  assert.equal(revokedAudit.payload.reason, 'user asked')
  store.close()
})

test('life_todo completes and reopens idempotently with an epoch guard', async () => {
  const store = makeStore('s1')
  const created = await run('life_todo', store, 's1', { action: 'create', content: 'call mom', dueAt: 123456 })
  assert.equal(created.ok, true)
  assert.equal(created.item.kind, 'todo')
  assert.equal(created.item.dueAt, 123456)

  const done = await run('life_todo', store, 's1', { action: 'complete', id: created.item.id })
  assert.equal(done.item.status, 'done')
  const doneAgain = await run('life_todo', store, 's1', { action: 'complete', id: created.item.id })
  assert.equal(doneAgain.item.status, 'done')
  const reopen = await run('life_todo', store, 's1', { action: 'reopen', id: created.item.id })
  assert.equal(reopen.item.status, 'active')

  const changes = store.exportAudit('s1', 100).filter((entry) => entry.event === 'sandbox_tool_status_changed')
  assert.equal(changes.length, 2, 'an idempotent transition must not add another audit entry')
  assert.deepEqual(changes.map((entry) => entry.payload.to).sort(), ['active', 'done'])

  const stale = await run('life_todo', store, 's1', { action: 'complete', id: created.item.id, expectedEpoch: 99 })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'STALE_EPOCH')
  assert.equal(store.listSandboxItems('s1')[0].status, 'active')
  store.close()
})

test('life_reminder requires dueAt and listDueReminders only returns active due reminders', async () => {
  const store = makeStore('s1')
  const missing = await run('life_reminder', store, 's1', { action: 'create', content: 'stand up' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'INVALID_ARGUMENT')

  const due = await run('life_reminder', store, 's1', { action: 'create', content: 'past due', dueAt: 1000 })
  const future = await run('life_reminder', store, 's1', { action: 'create', content: 'future', dueAt: 5000 })
  assert.equal(due.item.kind, 'reminder')
  assert.equal(future.ok, true)

  const at2000 = listDueReminders(store, 's1', { now: 2000 })
  assert.deepEqual(at2000.items.map((item) => item.id), [due.item.id])
  assert.equal(at2000.total, 1)

  const revoked = await run('life_reminder', store, 's1', { action: 'revoke', id: due.item.id })
  assert.equal(revoked.item.status, 'revoked')
  assert.equal(listDueReminders(store, 's1', { now: 2000 }).items.length, 0, 'revoked reminders are not due')
  assert.deepEqual(listDueReminders(store, 's1', { now: 6000 }).items.map((item) => item.id), [future.item.id])
  store.close()
})

test('writes require an active lifecycle and current epoch; owner revocation still works while paused', async () => {
  const store = makeStore('s1')
  const first = await run('life_note', store, 's1', { action: 'create', content: 'epoch one' })
  assert.equal(first.item.epoch, 1)

  store.transitionLifecycle('s1', 'archived', { by: 'owner', reason: 'test pause' })
  const blocked = await run('life_note', store, 's1', { action: 'create', content: 'blocked' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'LIFECYCLE_NOT_ACTIVE')
  const blockedRevoke = await run('life_note', store, 's1', { action: 'revoke', id: first.item.id, expectedEpoch: 1 })
  assert.equal(blockedRevoke.error.code, 'LIFECYCLE_NOT_ACTIVE')

  const removed = revokeSandboxItem(store, 's1', first.item.id, { by: 'user', reason: '用户已移除' })
  assert.equal(removed.status, 'revoked')
  const removedAudit = store.exportAudit('s1', 100).find((entry) => entry.event === 'sandbox_item_revoked')
  assert.equal(removedAudit.payload.by, 'user')
  assert.equal(removedAudit.payload.reason, '用户已移除')

  const authorization = store.createOwnerAuthorization({
    subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request',
  })
  store.transitionLifecycle('s1', 'active', { authorizationRef: authorization.authorizationId, by: 'owner', reason: 'resume' })
  assert.equal(store.getLifecycle('s1').epoch, 2)

  const second = await run('life_note', store, 's1', { action: 'create', content: 'epoch two' })
  assert.equal(second.item.epoch, 2)
  assert.match(second.item.id, /^sandbox:2:/)
  const staleWrite = await run('life_note', store, 's1', { action: 'create', content: 'stale', expectedEpoch: 1 })
  assert.equal(staleWrite.ok, false)
  assert.equal(staleWrite.error.code, 'STALE_EPOCH')
  assert.equal(staleWrite.epoch, 2)

  const list = await run('life_note', store, 's1', { action: 'list' })
  assert.deepEqual(list.items.map((item) => item.epoch).sort(), [1, 2])
  store.close()
})

test('subject scope and item kind are enforced for list, complete and revoke', async () => {
  const store = makeStore('s1')
  store.addSubject('s2', 'other')
  store.ensureGenesis({ subjectId: 's2', createdBy: 'owner', host: 'dsh', initialPermissions: { local: true } })
  store.ensureLifecycle('s2')

  const created = await run('life_note', store, 's1', { action: 'create', content: 's1 note' })
  const otherList = await run('life_note', store, 's2', { action: 'list' })
  assert.equal(otherList.items.length, 0)

  const otherRevoke = await run('life_note', store, 's2', { action: 'revoke', id: created.item.id })
  assert.equal(otherRevoke.ok, false)
  assert.equal(otherRevoke.error.code, 'NOT_FOUND')
  assert.throws(
    () => revokeSandboxItem(store, 's2', created.item.id, { by: 'user' }),
    (error) => error.code === 'NOT_FOUND',
  )

  const mismatch = await run('life_todo', store, 's1', { action: 'complete', id: created.item.id })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.error.code, 'KIND_MISMATCH')
  assert.equal((await run('life_note', store, 's1', { action: 'list' })).items[0].status, 'active')
  store.close()
})

test('argument validation and handler errors are returned as normal tool results', async () => {
  const store = makeStore('s1')
  const note = toolFor('life_note', store, 's1')
  const empty = await note.execute({ action: 'create', content: '   ' })
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'INVALID_ARGUMENT')
  assert.equal((await note.execute({ action: 'create', content: 'x'.repeat(2001) })).error.code, 'INVALID_ARGUMENT')
  assert.equal((await note.execute({ action: 'create', content: 'ok', dueAt: 123 })).error.code, 'INVALID_ARGUMENT')
  assert.equal((await note.execute({ action: 'delete', id: 'x' })).error.code, 'INVALID_ACTION')
  assert.equal((await note.execute(null)).error.code, 'INVALID_ARGUMENT')
  assert.equal((await note.execute({ action: 'create', content: 'valid', expectedEpoch: 3 })).error.code, 'STALE_EPOCH')
  assert.equal(store.listSandboxItems('s1').length, 0)

  const rendered = note.output.render({ action: 'list' }, {
    ok: true,
    action: 'list',
    subjectId: 's1',
    epoch: 1,
    items: [{ id: 'sandbox:1:x', kind: 'note', content: 'hello', status: 'active', dueAt: null, epoch: 1, createdAt: 1, updatedAt: 1 }],
    total: 1,
    truncated: false,
  })
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /1\/1 note\(s\) for s1 at epoch 1/)
  const failed = note.output.render({}, { ok: false, action: 'create', subjectId: 's1', epoch: 1, error: { code: 'X', message: 'bad' } })
  assert.match(failed[0].text, /failed: X - bad/)
  store.close()
})

test('list limit clamps and marks truncation', async () => {
  const store = makeStore('s1')
  for (const content of ['one', 'two', 'three']) {
    await run('life_note', store, 's1', { action: 'create', content })
  }
  const page = await run('life_note', store, 's1', { action: 'list', limit: 2 })
  assert.equal(page.items.length, 2)
  assert.equal(page.total, 3)
  assert.equal(page.truncated, true)
  const capped = await run('life_note', store, 's1', { action: 'list', limit: 999 })
  assert.equal(capped.items.length, 3)
  assert.equal(capped.truncated, false)
  assert.equal((await run('life_note', store, 's1', { action: 'list', limit: 0 })).error.code, 'INVALID_ARGUMENT')
  store.close()
})

test('handlers touch only sandbox, lifecycle/genesis and audit store methods', async () => {
  const backing = makeStore('s1')
  const used = new Set()
  const store = new Proxy(backing, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof value !== 'function') return value
      return (...args) => {
        used.add(String(property))
        return value.apply(target, args)
      }
    },
  })
  const definitions = Object.fromEntries(
    createSandboxTools({ store, subjectId: 's1' }).map((definition) => [definition.name, definition]),
  )
  const note = await definitions.life_note.execute({ action: 'create', content: 'n' }, { signal: new AbortController().signal })
  await definitions.life_note.execute({ action: 'list' }, { signal: new AbortController().signal })
  await definitions.life_note.execute({ action: 'revoke', id: note.item.id }, { signal: new AbortController().signal })
  const todo = await definitions.life_todo.execute({ action: 'create', content: 't' }, { signal: new AbortController().signal })
  await definitions.life_todo.execute({ action: 'complete', id: todo.item.id }, { signal: new AbortController().signal })
  await definitions.life_todo.execute({ action: 'reopen', id: todo.item.id }, { signal: new AbortController().signal })
  listDueReminders(store, 's1', { now: Date.now() })
  revokeSandboxItem(store, 's1', todo.item.id, { by: 'user' })

  const allowed = new Set(['getGenesis', 'getLifecycle', 'listSandboxItems', 'addSandboxItem', 'updateSandboxItem', 'recordAudit'])
  for (const method of used) assert.ok(allowed.has(method), `unexpected store method: ${method}`)
  assert.equal(used.has('deleteSandboxItem'), false)
  assert.equal(used.has('backupTo'), false)
  backing.close()
})

test('missing genesis and disabled local permission fail closed', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'no genesis')
  store.addSubject('s2', 'disabled')
  store.ensureGenesis({ subjectId: 's2', createdBy: 'owner', host: 'dsh', initialPermissions: { local: false } })
  store.ensureLifecycle('s2')

  const noGenesis = await run('life_note', store, 's1', { action: 'list' })
  assert.equal(noGenesis.ok, false)
  assert.equal(noGenesis.error.code, 'GENESIS_REQUIRED')
  const disabled = await run('life_note', store, 's2', { action: 'create', content: 'x' })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.error.code, 'SANDBOX_DISABLED')
  store.close()
})

test('apply uses an ambient lifeStore service and a supplied writer without closing the store', async () => {
  const store = makeStore('s1')
  const disposers = []
  const submitted = []
  const writer = {
    submit(task) {
      submitted.push(task)
      return Promise.resolve().then(task)
    },
  }
  const ctx = {
    tools: { register() { return () => {} } },
    get(name) { return name === 'lifeStore' ? store : undefined },
    effect(fn) { disposers.push(fn()) },
  }
  const definitions = apply(ctx, { subjectId: 's1', writer })
  assert.deepEqual(definitions.map((tool) => tool.name), [...TOOL_NAMES, IDENTITY_PROPOSE_TOOL])
  const note = definitions.find((tool) => tool.name === 'life_note')
  const created = await note.execute({ action: 'create', content: 'shared' })
  assert.equal(created.ok, true)
  assert.equal(submitted.length, 1, 'every tool call goes through the supplied writer')
  assert.equal(disposers.length, 0, 'an injected store is not owned and not closed on unload')
  const listed = await note.execute({ action: 'list' })
  assert.equal(listed.items.length, 1)
  store.close()
})

test('openSharedSandboxStore reuses one connection per path and closes it on the last release', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-sandbox-shared-'))
  try {
    const dbPath = join(dir, 'life.db')
    const first = openSharedSandboxStore(dbPath, { busyTimeoutMs: 1234 })
    assert.equal(first.created, true)
    assert.equal(first.dbPath, dbPath)
    first.store.addSubject('s1', 'seed')
    const second = openSharedSandboxStore(dbPath)
    assert.equal(second.store, first.store)
    assert.equal(second.created, false)
    assert.equal(first.release(), false, 'second holder keeps the connection open')
    assert.equal(second.release(), true, 'last release closes it')
    const third = openSharedSandboxStore(dbPath)
    assert.notEqual(third.store, first.store, 'a closed shared store is reopened on demand')
    third.release()
    assert.equal(third.release(), false, 'release is idempotent')
    const memory = openSharedSandboxStore(':memory:')
    assert.equal(memory.dbPath, ':memory:', 'an in-memory store is never resolved into a file path')
    assert.equal(memory.release(), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('two tool mounts on the same root share the store and the shared SingleWriter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-sandbox-mount-'))
  try {
    const dbPath = join(dir, 'life.db')
    const seed = openSharedSandboxStore(dbPath)
    seed.store.addSubject('s1', 'shared')
    seed.store.ensureGenesis({ subjectId: 's1', createdBy: 'owner', host: 'dsh', initialPermissions: { local: true } })
    seed.store.ensureLifecycle('s1')

    const disposers = []
    const makeCtx = () => ({
      tools: { register() { return () => {} } },
      effect(fn) { disposers.push(fn()) },
    })
    const first = apply(makeCtx(), { root: dir, subjectId: 's1' })
    const second = apply(makeCtx(), { root: dir, subjectId: 's1' })
    const shared = openSharedSandboxStore(dbPath)
    assert.equal(shared.store, seed.store)

    const noteA = first.find((tool) => tool.name === 'life_note')
    const noteB = second.find((tool) => tool.name === 'life_note')
    const created = await noteA.execute({ action: 'create', content: 'from mount one' })
    assert.equal(created.ok, true)
    const listed = await noteB.execute({ action: 'list' })
    assert.equal(listed.items.length, 1, 'the second mount sees the first mount write through the shared store')
    assert.equal(getSharedWriter(seed.store), getSharedWriter(seed.store), 'one writer per shared store')
    assert.notEqual(getSharedWriter(seed.store), getSharedWriter(makeStore('other')), 'different stores get different writers')

    for (const dispose of disposers) dispose()
    assert.equal(shared.store.listSandboxItems('s1').length, 1, 'disposing mounts does not close a store others still hold')
    shared.release()
    seed.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
