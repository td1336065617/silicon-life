/**
 * 审计一般项：租约降级告警（滑窗）与 SIGTERM/SIGINT 主动释放。
 * 纯单元测试，目标可注入（fake EventEmitter / 假时钟），不向真实进程发信号。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  LeaseUnavailableAlertTracker,
  WRITER_LEASE_UNAVAILABLE_SUSTAINED,
  installSignalLeaseRelease,
} from './writer-lease.mjs'

function fakeProcessTarget() {
  const target = new EventEmitter()
  target.pid = 4242
  target.killed = []
  target.kill = (pid, signal) => {
    target.killed.push({ pid, signal })
    return true
  }
  return target
}

test('LeaseUnavailableAlertTracker: 3 events in 5 minutes raise one alert per cooldown, sliding window', () => {
  const t0 = 1_800_000_000_000
  let t = t0
  const tracker = new LeaseUnavailableAlertTracker({
    threshold: 3, windowMs: 1000, cooldownMs: 500, now: () => t,
  })
  assert.equal(tracker.record(), null)
  t += 100
  assert.equal(tracker.record(), null)
  t += 100
  const alert = tracker.record()
  assert.ok(alert, 'the third event inside the window must raise an alert')
  assert.equal(alert.code, WRITER_LEASE_UNAVAILABLE_SUSTAINED)
  assert.equal(alert.count, 3)
  assert.equal(alert.threshold, 3)
  assert.equal(alert.window, 1000)
  assert.equal(alert.windowMs, 1000)

  // Still inside the cooldown: no duplicate alert.
  t += 100
  assert.equal(tracker.record(), null)
  // Cooldown elapsed, events still inside the window: alert again with count 5.
  t += 600
  const second = tracker.record()
  assert.ok(second)
  assert.equal(second.count, 5)

  // Sliding window: once old events fall out, the count resets.
  const fresh = new LeaseUnavailableAlertTracker({ threshold: 2, windowMs: 1000, now: () => t })
  assert.equal(fresh.record(t0), null)
  assert.equal(fresh.record(t0 + 1500), null, 'the first event fell out of the window')
  assert.equal(fresh.count, 1)
  const freshAlert = fresh.record(t0 + 1600)
  assert.ok(freshAlert)
  assert.equal(freshAlert.count, 2)

  // Threshold 1 alerts on the first event.
  const single = new LeaseUnavailableAlertTracker({ threshold: 1, windowMs: 1000, now: () => t })
  assert.equal(single.record(t0).code, WRITER_LEASE_UNAVAILABLE_SUSTAINED)
})

test('installSignalLeaseRelease: SIGTERM releases every held lease and re-raises only when sole listener', () => {
  const released = []
  const leases = new Set([
    { release() { released.push('release') } },
    { close() { released.push('close') } },
    { release() { throw new Error('lease release failed') } },
  ])
  const target = fakeProcessTarget()
  const errors = []
  const dispose = installSignalLeaseRelease({
    getLeases: () => leases, target, onError: (error) => errors.push(error),
  })
  assert.equal(target.listenerCount('SIGTERM'), 1)
  assert.equal(target.listenerCount('SIGINT'), 1)

  target.emit('SIGTERM')
  assert.deepEqual(released.sort(), ['close', 'release'], 'all leases are released even when one throws')
  assert.equal(errors.length, 1)
  assert.deepEqual(target.killed, [{ pid: 4242, signal: 'SIGTERM' }],
    'as the sole listener, the signal is re-raised with the default disposition')
  assert.equal(target.listenerCount('SIGTERM'), 0, 'the fired listener removed itself')
  assert.equal(target.listenerCount('SIGINT'), 1, 'the other signal listener is untouched')
  dispose()
  assert.equal(target.listenerCount('SIGINT'), 0)

  // When the host has its own listener, the host keeps control (no re-raise).
  const host = fakeProcessTarget()
  host.on('SIGTERM', () => {})
  const hostReleased = []
  const disposeHost = installSignalLeaseRelease({
    getLeases: () => [{ release() { hostReleased.push('released') } }], target: host,
  })
  host.emit('SIGTERM')
  assert.deepEqual(hostReleased, ['released'])
  assert.deepEqual(host.killed, [], 'must not force-exit when the host handles the signal')
  disposeHost()
  assert.equal(host.listenerCount('SIGTERM'), 1, 'only our listener is removed')
})
