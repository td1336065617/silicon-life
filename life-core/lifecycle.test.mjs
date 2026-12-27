import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'

test('lifecycle transitions enforce authority and epoch', () => {
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test')
  assert.equal(s.getLifecycle('s1'), null)
  const active = s.ensureLifecycle('s1')
  assert.equal(active.state, 'active')
  assert.equal(s.transitionLifecycle('s1', 'paused', { by: 'user', authorizationRef: 'auth-1' }).to, 'paused')
  assert.throws(() => s.transitionLifecycle('s1', 'retired', { by: 'user' }), /authorization_ref/)
  const archived = s.transitionLifecycle('s1', 'archived', { by: 'user', authorizationRef: 'auth-2' })
  assert.equal(archived.to, 'archived')
  const restoreAuth = s.createOwnerAuthorization({ subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request' }).authorizationId
  const restored = s.transitionLifecycle('s1', 'active', { by: 'user', authorizationRef: restoreAuth, interruptionNotice: '恢复自 archive；epoch 递增' })
  assert.equal(restored.epoch, 2)
  assert.notEqual(restored.writeAuthority, active.writeAuthority)
  assert.equal(s.getLifecycle('s1').state, 'active')
  const deleteAuth = s.createOwnerAuthorization({ subjectId: 's1', action: 'deleted', grantedBy: 'owner', decisionCode: 'owner_exit' }).authorizationId
  const deleted = s.transitionLifecycle('s1', 'deleted', { by: 'user', authorizationRef: deleteAuth })
  assert.equal(deleted.to, 'deleted')
  assert.throws(() => s.transitionLifecycle('s1', 'active', { authorizationRef: 'auth-5' }), /invalid lifecycle transition/)
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM lifecycle_transitions').get().n, 5)
  s.close()
})

test('backup recovery increments epoch and replaces write authority', () => {
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test')
  const before = s.ensureLifecycle('s1')
  const auth = s.createOwnerAuthorization({ subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request' }).authorizationId
  const recovered = s.recoverLifecycle('s1', { authorizationRef: auth, missingSegment: '2026-12-24T00:00Z..01:00Z', interruptionNotice: '恢复自备份' })
  assert.equal(recovered.epoch, 2)
  assert.notEqual(recovered.writeAuthority, before.write_authority)
  assert.equal(s.hasWriteAuthority('s1', recovered.writeAuthority), true)
  assert.equal(s.hasWriteAuthority('s1', before.write_authority), false)
  assert.equal(s.getLifecycle('s1').interruption_notice, '恢复自备份')
  assert.equal(s.getLifecycle('s1').missing_segment, '2026-12-24T00:00Z..01:00Z')
  assert.equal(s.clearInterruptionNotice('s1'), true)
  assert.equal(s.getLifecycle('s1').interruption_notice, null)
  s.close()
})

test('LifeStore can delegate authorization to independent GovernanceLedger', async () => {
  const { GovernanceLedger } = await import('./governance-ledger.mjs')
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test'); s.ensureLifecycle('s1')
  const g = new GovernanceLedger(':memory:'); s.attachGovernance(g)
  const auth = s.createOwnerAuthorization({
    subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request',
    expiresAt: Date.now() + 60_000, grantorSessionRef: 'session:1', grantorEpoch: 1,
    scope: { action: 'active' }, targets: ['s1'],
  })
  assert.equal(s.isAuthorizationValid(auth.authorizationId, {
    subjectId: 's1', action: 'active', sessionRef: 'session:1', epoch: 1,
    scope: { action: 'active' }, targets: ['s1'],
  }), true)
  s.transitionLifecycle('s1', 'paused', { by: 'owner' })
  const r = s.transitionLifecycle('s1', 'active', {
    by: 'owner', authorizationRef: auth.authorizationId,
    sessionRef: 'session:1', epoch: 1, scope: { action: 'active' }, targets: ['s1'],
  })
  assert.equal(r.epoch, 1)
  s.close(); g.close()
})
