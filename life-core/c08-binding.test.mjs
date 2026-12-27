import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'

function setup(subjectId = 's1') {
  const store = new LifeStore(':memory:')
  store.addSubject(subjectId, 'test')
  const lifecycle = store.ensureLifecycle(subjectId)
  const ledger = new GovernanceLedger(':memory:')
  store.attachGovernance(ledger)
  return { store, ledger, lifecycle }
}

function closeAll({ store, ledger }) {
  store.close()
  ledger.close()
}

function authRecord(overrides = {}) {
  return {
    subjectId: 's1',
    action: 'active',
    grantedBy: 'owner',
    decisionCode: 'owner_request',
    expiresAt: Date.now() + 60_000,
    grantorSessionRef: 'session:1',
    grantorEpoch: 1,
    scope: { action: 'active' },
    targets: ['s1'],
    ...overrides,
  }
}

test('governance-backed owner authorization requires explicit binding fields', () => {
  const fields = [
    ['expiresAt', /explicit expiresAt/],
    ['grantorSessionRef', /explicit grantorSessionRef/],
    ['grantorEpoch', /explicit grantorEpoch/],
    ['scope', /explicit scope/],
    ['targets', /explicit targets/],
  ]
  for (const [field, pattern] of fields) {
    const ctx = setup()
    const record = authRecord()
    delete record[field]
    assert.throws(() => ctx.store.createOwnerAuthorization(record), pattern)
    assert.equal(ctx.ledger.listOwnerAuthorizations({ subjectId: 's1' }).length, 0)
    closeAll(ctx)
  }

  // Null is just as forbidden as omission: nothing may be silently defaulted.
  for (const field of fields.map(([name]) => name)) {
    const ctx = setup()
    assert.throws(() => ctx.store.createOwnerAuthorization(authRecord({ [field]: null })), new RegExp(field))
    closeAll(ctx)
  }
})

test('explicit authorization binds session, epoch, scope, targets and idempotency key', () => {
  const ctx = setup()
  const auth = ctx.store.createOwnerAuthorization(authRecord({ idempotencyKey: 'c08-key-1' }))
  const id = auth.authorizationId
  const check = {
    subjectId: 's1',
    action: 'active',
    sessionRef: 'session:1',
    epoch: 1,
    scope: { action: 'active' },
    targets: ['s1'],
    idempotencyKey: 'c08-key-1',
  }
  assert.equal(ctx.store.isAuthorizationValid(id, check), true)
  assert.equal(ctx.store.isAuthorizationValid(id, { ...check, subjectId: 's2' }), false)
  assert.equal(ctx.store.isAuthorizationValid(id, { ...check, action: 'deleted' }), false)
  assert.equal(ctx.store.isAuthorizationValid(id, { ...check, sessionRef: 'session:2' }), false)
  assert.equal(ctx.store.isAuthorizationValid(id, { ...check, epoch: 2 }), false)
  assert.equal(ctx.store.isAuthorizationValid(id, { ...check, scope: { action: 'active', extra: 'x' } }), false)
  assert.equal(ctx.store.isAuthorizationValid(id, { ...check, targets: ['s2'] }), false)
  assert.equal(ctx.store.isAuthorizationValid(id, { ...check, idempotencyKey: 'c08-key-2' }), false)
  closeAll(ctx)
})

test('transitionLifecycle hard-binds the authorization to the execution context', () => {
  const ctx = setup()
  const { store } = ctx
  const auth = store.createOwnerAuthorization(authRecord({
    action: 'retired',
    scope: { action: 'retired', reason: 'cleanup' },
    idempotencyKey: 'retire-1',
  }))
  const id = auth.authorizationId
  store.transitionLifecycle('s1', 'paused', { by: 'owner' })

  const base = {
    by: 'owner',
    authorizationRef: id,
    sessionRef: 'session:1',
    epoch: 1,
    scope: { action: 'retired' },
    targets: ['s1'],
    idempotencyKey: 'retire-1',
  }
  assert.throws(() => store.transitionLifecycle('s1', 'retired', { by: 'owner', authorizationRef: id }),
    /requires execution sessionRef and epoch/)
  assert.throws(() => store.transitionLifecycle('s1', 'retired', { ...base, sessionRef: 'session:2' }),
    /authorization_ref invalid/)
  assert.throws(() => store.transitionLifecycle('s1', 'retired', { ...base, epoch: 0 }),
    /execution epoch does not match lifecycle epoch/)
  assert.throws(() => store.transitionLifecycle('s1', 'retired', { ...base, scope: { action: 'retired', reason: 'other' } }),
    /authorization_ref invalid/)
  assert.throws(() => store.transitionLifecycle('s1', 'retired', { ...base, targets: ['s2'] }),
    /authorization_ref invalid/)
  assert.throws(() => store.transitionLifecycle('s1', 'retired', { ...base, idempotencyKey: 'retire-2' }),
    /authorization_ref invalid/)
  assert.equal(store.getLifecycle('s1').state, 'paused')

  const retired = store.transitionLifecycle('s1', 'retired', base)
  assert.equal(retired.to, 'retired')
  assert.equal(store.getLifecycle('s1').state, 'retired')
  closeAll(ctx)
})

test('stale-epoch and wrong-subject/wrong-action authorizations are rejected on lifecycle transitions', () => {
  const ctx = setup()
  const { store } = ctx
  store.addSubject('s2', 'other')
  const restoreAuth = store.createOwnerAuthorization(authRecord({
    action: 'active',
    scope: { action: 'active' },
  }))
  store.transitionLifecycle('s1', 'paused', { by: 'owner' })
  store.transitionLifecycle('s1', 'archived', { by: 'owner' })
  const restored = store.transitionLifecycle('s1', 'active', {
    by: 'owner',
    authorizationRef: restoreAuth.authorizationId,
    sessionRef: 'session:1',
    epoch: 1,
    scope: { action: 'active' },
    targets: ['s1'],
  })
  assert.equal(restored.epoch, 2)

  // Authorization granted in epoch 1 cannot authorize an epoch-2 delete.
  const oldAuth = store.createOwnerAuthorization(authRecord({
    action: 'deleted', grantorEpoch: 1, scope: { action: 'deleted' },
  }))
  assert.throws(() => store.transitionLifecycle('s1', 'deleted', {
    by: 'owner', authorizationRef: oldAuth.authorizationId, sessionRef: 'session:1', epoch: 2, scope: { action: 'deleted' },
  }), /authorization_ref invalid/)

  // A grant for another subject is not a valid object for s1.
  const otherSubjectAuth = store.createOwnerAuthorization(authRecord({
    subjectId: 's2', action: 'deleted', grantorEpoch: 2, scope: { action: 'deleted' }, targets: ['s2'],
  }))
  assert.throws(() => store.transitionLifecycle('s1', 'deleted', {
    by: 'owner', authorizationRef: otherSubjectAuth.authorizationId, sessionRef: 'session:1', epoch: 2, scope: { action: 'deleted' },
  }), /authorization_ref invalid/)

  // A grant for another action is not a valid object for a delete.
  const wrongActionAuth = store.createOwnerAuthorization(authRecord({
    action: 'retired', grantorEpoch: 2, scope: { action: 'retired' },
  }))
  assert.throws(() => store.transitionLifecycle('s1', 'deleted', {
    by: 'owner', authorizationRef: wrongActionAuth.authorizationId, sessionRef: 'session:1', epoch: 2, scope: { action: 'deleted' },
  }), /authorization_ref invalid/)

  const currentAuth = store.createOwnerAuthorization(authRecord({
    action: 'deleted', grantorEpoch: 2, scope: { action: 'deleted' },
  }))
  const deleted = store.transitionLifecycle('s1', 'deleted', {
    by: 'owner',
    authorizationRef: currentAuth.authorizationId,
    sessionRef: 'session:1',
    epoch: 2,
    scope: { action: 'deleted' },
    targets: ['s1'],
  })
  assert.equal(deleted.to, 'deleted')
  closeAll(ctx)
})

test('recoverLifecycle hard-binds the authorization to the execution context', () => {
  const ctx = setup()
  const { store } = ctx
  const auth = store.createOwnerAuthorization(authRecord({ idempotencyKey: 'recover-1' }))
  const base = {
    authorizationRef: auth.authorizationId,
    sessionRef: 'session:1',
    epoch: 1,
    scope: { action: 'active' },
    targets: ['s1'],
    idempotencyKey: 'recover-1',
  }
  assert.throws(() => store.recoverLifecycle('s1', { authorizationRef: auth.authorizationId }),
    /requires execution sessionRef and epoch/)
  assert.throws(() => store.recoverLifecycle('s1', { ...base, sessionRef: 'session:2' }),
    /authorization_ref invalid/)
  assert.throws(() => store.recoverLifecycle('s1', { ...base, epoch: 0 }),
    /execution epoch does not match lifecycle epoch/)
  assert.throws(() => store.recoverLifecycle('s1', { ...base, scope: { action: 'active', extra: 'x' } }),
    /authorization_ref invalid/)
  assert.throws(() => store.recoverLifecycle('s1', { ...base, targets: ['s2'] }),
    /authorization_ref invalid/)
  assert.throws(() => store.recoverLifecycle('s1', { ...base, idempotencyKey: 'recover-2' }),
    /authorization_ref invalid/)
  assert.equal(store.getLifecycle('s1').epoch, 1)

  const recovered = store.recoverLifecycle('s1', base)
  assert.equal(recovered.epoch, 2)

  // The epoch-1 grant is stale after recovery advanced the lifecycle to epoch 2.
  const staleAuth = store.createOwnerAuthorization(authRecord({ grantorEpoch: 1, scope: { action: 'active' } }))
  assert.throws(() => store.recoverLifecycle('s1', {
    authorizationRef: staleAuth.authorizationId, sessionRef: 'session:1', epoch: 2, scope: { action: 'active' },
  }), /authorization_ref invalid/)
  closeAll(ctx)
})

test('expired and revoked authorizations are rejected on hard-bound transitions', () => {
  const ctx = setup()
  const { store } = ctx
  const now = Date.now()
  const expired = store.createOwnerAuthorization(authRecord({
    action: 'retired',
    grantedAt: now - 5_000,
    expiresAt: now - 1_000,
    scope: { action: 'retired' },
  }))
  store.transitionLifecycle('s1', 'paused', { by: 'owner' })
  assert.throws(() => store.transitionLifecycle('s1', 'retired', {
    by: 'owner', authorizationRef: expired.authorizationId, sessionRef: 'session:1', epoch: 1, scope: { action: 'retired' },
  }), /authorization_ref invalid/)

  const revoked = store.createOwnerAuthorization(authRecord({
    action: 'retired', scope: { action: 'retired' },
  }))
  assert.equal(store.revokeOwnerAuthorization(revoked.authorizationId), true)
  assert.throws(() => store.transitionLifecycle('s1', 'retired', {
    by: 'owner', authorizationRef: revoked.authorizationId, sessionRef: 'session:1', epoch: 1, scope: { action: 'retired' },
  }), /authorization_ref invalid/)
  assert.equal(store.getLifecycle('s1').state, 'paused')
  closeAll(ctx)
})
