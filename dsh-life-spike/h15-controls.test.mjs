import test from 'node:test'
import assert from 'node:assert/strict'
import { ExitController } from './h15-controls.mjs'

test('confirm cannot skip the first step', () => {
  const c = new ExitController()
  assert.equal(c.request('s', 'confirm', 'local_only').kind, 'error')
  assert.equal(c.request('s', '', 'local_only').kind, 'first')
})

test('second request confirms and resets caller state', () => {
  const c = new ExitController()
  assert.equal(c.request('s', '', 'local_only').kind, 'first')
  assert.equal(c.request('s', '', 'local_only').kind, 'confirm')
})

test('unexpected second input cancels', () => {
  const c = new ExitController()
  c.request('s', '', 'local_only')
  assert.equal(c.request('s', 'foo', 'local_only').kind, 'error')
  assert.equal(c.request('s', '', 'off').kind, 'success')
})

test('expired pending confirmation is rejected', () => {
  let now = 0
  const c = new ExitController({ ttlMs: 100, now: () => now })
  c.request('s', '', 'local_only')
  now = 200
  assert.equal(c.request('s', '', 'local_only').kind, 'error')
})
