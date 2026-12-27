import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'

test('subject expressions and owner authorizations are scoped and revocable', () => {
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test')
  const expression = s.createSubjectExpression({ subjectId: 's1', action: 'delete', subjectExpression: 'not_requested', requestedBy: 'owner' })
  assert.match(expression.id, /^expression:/)
  assert.throws(() => s.createSubjectExpression({ subjectId: 's1', action: 'delete', subjectExpression: 'expressed_yes', requestedBy: 'model' }), /subject expression must be recorded/)
  const auth = s.createOwnerAuthorization({ subjectId: 's1', action: 'restore', grantedBy: 'owner', decisionCode: 'owner_request', grantedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000, idempotencyKey: 'restore-1' })
  assert.equal(s.isAuthorizationValid(auth.authorizationId, { subjectId: 's1', action: 'restore' }), true)
  assert.equal(s.isAuthorizationValid(auth.authorizationId, { subjectId: 's1', action: 'delete' }), false)
  assert.equal(s.revokeOwnerAuthorization(auth.authorizationId), true)
  assert.equal(s.isAuthorizationValid(auth.authorizationId, { subjectId: 's1', action: 'restore' }), false)
  assert.throws(() => s.createOwnerAuthorization({ subjectId: 's1', action: 'delete', grantedBy: 'model', decisionCode: 'owner_exit' }), /granted by owner/)
  s.close()
})
