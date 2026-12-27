import test from 'node:test'
import assert from 'node:assert/strict'
import { signHash, verifySignature } from './h08-signature.mjs'

test('signature verifies for the original hash', () => {
  const key = Buffer.from('test-key')
  const hash = 'a'.repeat(64)
  assert.equal(verifySignature(hash, signHash(hash, key), key), true)
})

test('signature fails after hash tamper', () => {
  const key = Buffer.from('test-key')
  const hash = 'a'.repeat(64)
  assert.equal(verifySignature('b'.repeat(64), signHash(hash, key), key), false)
})

test('signature fails for a different key', () => {
  const hash = 'a'.repeat(64)
  assert.equal(verifySignature(hash, signHash(hash, Buffer.from('k1')), Buffer.from('k2')), false)
})
