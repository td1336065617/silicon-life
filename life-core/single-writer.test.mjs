import test from 'node:test'
import assert from 'node:assert/strict'
import { SingleWriter } from './single-writer.mjs'

test('concurrent tasks run serially', async () => {
  const writer = new SingleWriter()
  let active = 0
  let peak = 0
  const task = async () => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 10))
    active -= 1
  }
  await Promise.all([writer.submit(task), writer.submit(task), writer.submit(task)])
  assert.equal(peak, 1)
})

test('same idempotency key executes once', async () => {
  const writer = new SingleWriter()
  let calls = 0
  const task = async () => { calls += 1; return calls }
  const [a, b] = await Promise.all([writer.runOnce('k', task), writer.runOnce('k', task)])
  assert.equal(a, 1)
  assert.equal(b, 1)
  assert.equal(calls, 1)
})

test('queue continues after a failed task', async () => {
  const writer = new SingleWriter()
  await assert.rejects(writer.submit(async () => { throw new Error('boom') }), /boom/)
  assert.equal(await writer.submit(async () => 'ok'), 'ok')
})

test('100 concurrent tasks remain serial and all complete', async () => {
  const writer = new SingleWriter()
  let active = 0
  let maxActive = 0
  const jobs = Array.from({ length: 100 }, (_, i) => writer.submit(async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 1))
    active -= 1
    return i
  }))
  const results = await Promise.all(jobs)
  assert.equal(maxActive, 1)
  assert.equal(new Set(results).size, 100)
})
