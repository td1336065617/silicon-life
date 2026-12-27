import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { SingleWriter } from './single-writer.mjs'
import { WRITER_LEASE_CODES, WriterLease, WriterLeaseError } from './writer-lease.mjs'

const CODE = WRITER_LEASE_CODES
const HERE = dirname(fileURLToPath(import.meta.url))
const MODULE_URL = pathToFileURL(join(HERE, 'writer-lease.mjs')).href
const STORE_URL = pathToFileURL(join(HERE, 'index.mjs')).href

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-writer-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function openStore(t, path) {
  const store = new LifeStore(path)
  t.after(() => { try { store.close() } catch {} })
  return store
}

function openLease(t, store, options = {}) {
  const lease = new WriterLease(store, options)
  t.after(() => { try { lease.close() } catch {} })
  return lease
}

function controlledClock(start = 1_800_000_000_000) {
  const clock = { t: start, now: () => clock.t, advance(ms) { clock.t += ms; return clock.t } }
  return clock
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isCode(code) {
  return (error) => {
    assert.ok(error instanceof WriterLeaseError, `expected WriterLeaseError, got ${error?.name}: ${error?.message}`)
    assert.equal(error.code, code)
    return true
  }
}

/* ------------------------------------------------------------------ */
/* In-process: LifeStore + SingleWriter + fake clock                   */
/* ------------------------------------------------------------------ */

test('双连接单活：第二个 writer 被拒绝，释放后以更高 epoch 接管', async (t) => {
  const dir = makeDir(t)
  const path = join(dir, 'life.db')
  const storeA = openStore(t, path)
  const storeB = openStore(t, path)
  const leaseA = openLease(t, storeA, { holder: 'ui' })
  const leaseB = openLease(t, storeB, { holder: 'capture' })

  const first = await leaseA.acquire({ ttlMs: 60_000 })
  assert.equal(first.epoch, 1)
  assert.equal(first.previousEpoch, 0)
  assert.equal(first.holder, 'ui')
  assert.equal(first.expiresAt, first.acquiredAt + 60_000)

  await assert.rejects(leaseA.acquire(), isCode(CODE.ALREADY_HELD))
  await assert.rejects(leaseB.acquire(), (error) => {
    assert.equal(error.code, CODE.LEASE_HELD)
    assert.equal(error.details.holder, 'ui')
    assert.equal(error.details.epoch, 1)
    assert.equal(error.details.expiresAt, first.expiresAt)
    return true
  })
  const seen = leaseB.inspect()
  assert.equal(seen.active, true)
  assert.equal(seen.holder, 'ui')
  assert.equal(seen.epoch, 1)
  assert.equal(seen.held, false)

  const receipt = leaseA.commit('first-write', () => {
    storeA.addSubject('s1', 'subject')
    return { id: 's1' }
  })
  assert.equal(receipt.duplicate, false)
  assert.equal(receipt.epoch, 1)
  assert.equal(receipt.epochSeq, 1)
  assert.deepEqual(receipt.result, { id: 's1' })
  // 另一个连接立即可见（同一个 SQLite 文件）
  assert.equal(storeB.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 's1'").get().n, 1)

  assert.equal(leaseA.release(), true)
  assert.equal(leaseA.held, false)
  const second = await leaseB.acquire({ ttlMs: 60_000 })
  assert.equal(second.epoch, 2)
  assert.equal(second.previousEpoch, 1)
  assert.equal(second.holder, 'capture')
  assert.equal(leaseA.release(), false)
  assert.equal(leaseB.held, true)
})

test('续期延长有效期；到期瞬间即失效；被接管后旧实例全部 OLD_EPOCH', async (t) => {
  const dir = makeDir(t)
  const store = openStore(t, join(dir, 'life.db'))
  const clock = controlledClock()
  const leaseA = openLease(t, store, { holder: 'a', now: clock.now })
  const leaseB = openLease(t, store, { holder: 'b', now: clock.now })

  const first = await leaseA.acquire({ ttlMs: 1000 })
  assert.equal(first.expiresAt, clock.t + 1000)

  clock.advance(600)
  const renewed = leaseA.renew()
  assert.equal(renewed.heartbeatAt, clock.t)
  assert.equal(renewed.expiresAt, clock.t + 1000)

  // 原有效期已过、续期后的有效期未到：仍挡住竞争者
  clock.advance(500) // t = +1100
  assert.equal(leaseA.assertHeld().epoch, 1)
  await assert.rejects(leaseB.acquire(), isCode(CODE.LEASE_HELD))

  // 边界：now == expires_at 即失效
  clock.advance(500) // t = +1600 == expiresAt
  assert.throws(() => leaseA.assertHeld(), isCode(CODE.LEASE_EXPIRED))
  assert.throws(() => leaseA.renew(), isCode(CODE.LEASE_EXPIRED))
  assert.equal(leaseA.held, false)

  const taken = await leaseB.acquire({ ttlMs: 1000 })
  assert.equal(taken.epoch, 2)
  assert.equal(taken.previousEpoch, 1)
  assert.throws(() => leaseA.assertHeld(), isCode(CODE.OLD_EPOCH))
  assert.throws(() => leaseA.renew(), isCode(CODE.OLD_EPOCH))
  let ran = false
  assert.throws(() => leaseA.commit('stale-after-expiry', () => { ran = true }), isCode(CODE.OLD_EPOCH))
  await assert.rejects(leaseA.submit(async () => { ran = true }), isCode(CODE.OLD_EPOCH))
  assert.equal(ran, false)
  assert.equal(leaseB.held, true)
  assert.equal(leaseB.commit('fresh', () => ({ fresh: true })).epoch, 2)
})

test('旧租约 token 被拒绝：同 epoch 不同 lease_id 为 LEASE_LOST，且不落账', async (t) => {
  const dir = makeDir(t)
  const store = openStore(t, join(dir, 'life.db'))
  const clock = controlledClock()
  const lease = openLease(t, store, { holder: 'a', now: clock.now })
  await lease.acquire({ ttlMs: 1000 })

  // 模拟库里的租约已被另一 lease_id 替换（epoch 相同）
  store.db.prepare("UPDATE writer_lease SET lease_id = 'forged-lease' WHERE slot = 1").run()
  assert.throws(() => lease.assertHeld(), isCode(CODE.LEASE_LOST))
  assert.throws(() => lease.renew(), isCode(CODE.LEASE_LOST))
  let ran = false
  assert.throws(() => lease.commit('forged', () => { ran = true }), isCode(CODE.LEASE_LOST))
  assert.equal(ran, false)
  await assert.rejects(lease.submit(async () => { ran = true }), isCode(CODE.LEASE_LOST))
  assert.equal(ran, false)
  assert.equal(lease.held, false)
  assert.equal(lease.release(), false)

  // 该行未到期前不能被抢占；到期后换代（epoch+1）
  await assert.rejects(lease.acquire(), isCode(CODE.LEASE_HELD))
  clock.advance(1001)
  const next = await lease.acquire({ ttlMs: 500 })
  assert.equal(next.epoch, 2)
  assert.equal(next.previousEpoch, 1)
  assert.equal(lease.held, true)
  const receipt = lease.commit('fresh', () => ({ ok: true }))
  assert.equal(receipt.epoch, 2)
  assert.equal(receipt.duplicate, false)
  assert.deepEqual(receipt.result, { ok: true })
})

test('CAS 唯一提交：同 key 回放、seq 单调、失败回滚、异步 fn 拒绝、库层唯一约束', async (t) => {
  const dir = makeDir(t)
  const store = openStore(t, join(dir, 'life.db'))
  const lease = openLease(t, store, { holder: 'a' })
  await lease.acquire({ ttlMs: 60_000 })

  let calls = 0
  const first = lease.commit('key-1', () => {
    calls += 1
    store.addSubject('s1', 'one')
    return { id: 's1', n: 1 }
  })
  assert.equal(first.duplicate, false)
  assert.equal(first.epoch, 1)
  assert.equal(first.epochSeq, 1)
  assert.equal(first.seq, 1)
  assert.deepEqual(first.result, { id: 's1', n: 1 })

  const replay = lease.commit('key-1', () => {
    calls += 1
    store.addSubject('s-other', 'other')
    return { id: 'other' }
  })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.epoch, 1)
  assert.equal(replay.epochSeq, 1)
  assert.equal(replay.seq, first.seq)
  assert.deepEqual(replay.result, { id: 's1', n: 1 })
  assert.equal(calls, 1)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 's-other'").get().n, 0)

  const second = lease.commit('key-2', () => ({ n: 2 }))
  assert.equal(second.duplicate, false)
  assert.equal(second.epochSeq, 2)
  assert.equal(second.seq, 2)
  assert.equal(lease.inspect().commitSeq, 2)

  // fn 抛错：业务写入与提交记录一起回滚，租约仍有效，可用同 key 重试
  assert.throws(() => lease.commit('key-boom', () => {
    store.addSubject('s-boom', 'boom')
    throw new Error('boom')
  }), /boom/)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 's-boom'").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'key-boom'").get().n, 0)
  assert.equal(lease.assertHeld().commitSeq, 2)
  const retried = lease.commit('key-boom', () => ({ retried: true }))
  assert.equal(retried.duplicate, false)
  assert.equal(retried.epochSeq, 3)
  assert.equal(retried.seq, 3)

  // 异步 fn 不能进 SQLite 事务
  assert.throws(() => lease.commit('key-async', async () => 'nope'), isCode(CODE.ASYNC_COMMIT_UNSUPPORTED))
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'key-async'").get().n, 0)
  assert.equal(lease.assertHeld().commitSeq, 3)

  assert.throws(() => lease.commit('', () => {}), isCode(CODE.COMMIT_KEY_REQUIRED))
  assert.throws(() => lease.commit('x', 'not-a-function'), isCode(CODE.INVALID_OPTIONS))

  // 唯一约束在库层生效（不是只靠进程内判断）
  assert.throws(() => store.db.prepare(
    "INSERT INTO writer_commits (commit_key, epoch, epoch_seq, lease_id, holder, committed_at, result_json) VALUES ('key-1', 1, 99, 'x', 'x', 0, 'null')",
  ).run(), /UNIQUE/)
  assert.throws(() => store.db.prepare(
    "INSERT INTO writer_commits (commit_key, epoch, epoch_seq, lease_id, holder, committed_at, result_json) VALUES ('key-other', 1, 1, 'x', 'x', 0, 'null')",
  ).run(), /UNIQUE/)

  // 新 epoch 重新从 epoch_seq = 1 计数，且传旧 epoch 的 commit 被拒
  lease.release()
  const reacquired = await lease.acquire({ ttlMs: 60_000 })
  assert.equal(reacquired.epoch, 2)
  let oldRan = false
  assert.throws(() => lease.commit('wrong-epoch', () => { oldRan = true }, { epoch: 1 }), isCode(CODE.OLD_EPOCH))
  assert.equal(oldRan, false)
  const fresh = lease.commit('epoch-2-key', () => ({ fresh: true }))
  assert.equal(fresh.duplicate, false)
  assert.equal(fresh.epoch, 2)
  assert.equal(fresh.epochSeq, 1)
})

test('SingleWriter 队列 fencing：排队期间失租则执行前/后都被拒绝，串行与幂等保持', async (t) => {
  const dir = makeDir(t)
  const store = openStore(t, join(dir, 'life.db'))
  const clock = controlledClock()
  const custom = new SingleWriter()
  const leaseA = openLease(t, store, { holder: 'a', now: clock.now, writer: custom })
  const leaseB = openLease(t, store, { holder: 'b', now: clock.now })
  await leaseA.acquire({ ttlMs: 1000 })
  assert.equal(leaseA.writer, custom)

  // 串行仍由既有 SingleWriter 保证
  let active = 0
  let peak = 0
  await Promise.all(Array.from({ length: 20 }, () => leaseA.submit(async () => {
    active += 1
    peak = Math.max(peak, active)
    await wait(2)
    active -= 1
  })))
  assert.equal(peak, 1)

  // runOnce 在途去重保持
  let onceCalls = 0
  const [r1, r2] = await Promise.all([
    leaseA.runOnce('same-key', async () => { onceCalls += 1; await wait(5); return 'done' }),
    leaseA.runOnce('same-key', async () => { onceCalls += 1; await wait(5); return 'done' }),
  ])
  assert.equal(r1, 'done')
  assert.equal(r2, 'done')
  assert.equal(onceCalls, 1)

  // 排队期间被接管：已开始的任务事后失租；尚未开始的任务执行前失租
  let signalStarted
  const started = new Promise((resolve) => { signalStarted = resolve })
  let unblock
  const blocked = new Promise((resolve) => { unblock = resolve })
  let firstRan = false
  let secondRan = false
  const pending = leaseA.submit(async () => {
    signalStarted()
    await blocked
    firstRan = true
    return 'first'
  })
  const queued = leaseA.submit(async () => { secondRan = true; return 'second' })
  await started
  clock.advance(1001)
  const taken = await leaseB.acquire({ ttlMs: 1000 })
  assert.equal(taken.epoch, 2)
  unblock()
  await assert.rejects(pending, isCode(CODE.OLD_EPOCH))
  await assert.rejects(queued, isCode(CODE.OLD_EPOCH))
  assert.equal(firstRan, true) // 已开始的工作无法撤回，但不会被报告为成功
  assert.equal(secondRan, false) // 未开始的任务被挡在写之前
  assert.equal(leaseB.commit('after-takeover', () => ({ ok: true })).epoch, 2)
})

test('submit 内 commit 成功后不因事后过期误报；失败任务不毒化队列', async (t) => {
  const dir = makeDir(t)
  const store = openStore(t, join(dir, 'life.db'))
  const clock = controlledClock()
  const lease = openLease(t, store, { holder: 'a', now: clock.now })
  await lease.acquire({ ttlMs: 1000 })

  const committed = await lease.submit(async () => {
    const receipt = lease.commit('inside-submit', () => ({ committed: true }))
    clock.advance(5000) // 提交成功之后租约过期（期间无人接管）
    return receipt
  })
  assert.equal(committed.duplicate, false)
  assert.deepEqual(committed.result, { committed: true })
  assert.throws(() => lease.commit('too-late', () => ({})), isCode(CODE.LEASE_EXPIRED))

  // 过期后可以重新取租约（epoch+1）；失败任务不阻塞后续队列
  const again = await lease.acquire({ ttlMs: 1000 })
  assert.equal(again.epoch, 2)
  await assert.rejects(lease.submit(async () => { throw new Error('boom') }), /boom/)
  assert.equal(await lease.submit(async () => 'after-boom'), 'after-boom')
})

test('自动续期在 TTL 内持续续期，停表后过期可被接管', async (t) => {
  const dir = makeDir(t)
  const store = openStore(t, join(dir, 'life.db'))
  const holder = openLease(t, store, { holder: 'auto', ttlMs: 400 })
  const contender = openLease(t, store, { holder: 'contender', ttlMs: 400 })
  await holder.acquire({ ttlMs: 400, autoRenew: true, renewIntervalMs: 80 })

  for (let i = 0; i < 4; i += 1) {
    await wait(150) // 累计 600ms > 400ms 原始 TTL
    await assert.rejects(contender.acquire(), isCode(CODE.LEASE_HELD))
    assert.equal(holder.assertHeld().epoch, 1)
  }

  holder.stopAutoRenew()
  const taken = await contender.acquire({ waitMs: 3000, pollMs: 40 })
  assert.equal(taken.epoch, 2)
  assert.equal(taken.previousEpoch, 1)
})

test('适配入口：路径/裸 DatabaseSync/LifeStore；close 释放；嵌套事务适配；参数校验', async (t) => {
  const dir = makeDir(t)
  const path = join(dir, 'life.db')
  const seed = new LifeStore(path)
  seed.close()

  const byPath = new WriterLease(path, { holder: 'by-path' })
  const first = await byPath.acquire({ ttlMs: 60_000 })
  assert.equal(first.epoch, 1)
  assert.equal(byPath.commit('path-commit', () => ({ kind: 'path' })).epoch, 1)
  byPath.close()
  byPath.close()
  assert.throws(() => byPath.commit('after-close', () => {}), isCode(CODE.CLOSED))
  assert.throws(() => byPath.assertHeld(), isCode(CODE.CLOSED))
  await assert.rejects(byPath.submit(async () => {}), isCode(CODE.CLOSED))

  // close() 已释放：下一任拿到 epoch 2
  const store = openStore(t, path)
  const lease = openLease(t, store, { holder: 'life-store' })
  const second = await lease.acquire({ ttlMs: 60_000 })
  assert.equal(second.epoch, 2)

  // 在调用方事务内 commit 以 SAVEPOINT 加入：fn 抛错只回滚自己的 savepoint；
  // 外层事务回滚时，先前成功的 commit 记录与业务写入也一起回滚。
  store.transaction(() => {
    store.addSubject('outer', 'outer')
    lease.commit('nested-rollback', () => { store.addSubject('nested-1', 'nested'); return { ok: true } })
    assert.throws(() => lease.commit('nested-throw', () => {
      store.addSubject('nested-2', 'nested')
      throw new Error('nested-boom')
    }), /nested-boom/)
  })
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 'outer'").get().n, 1)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 'nested-1'").get().n, 1)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 'nested-2'").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'nested-rollback'").get().n, 1)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'nested-throw'").get().n, 0)

  assert.throws(() => store.transaction(() => {
    lease.commit('nested-outer-rollback', () => { store.addSubject('nested-3', 'nested'); return { ok: true } })
    throw new Error('outer-boom')
  }), /outer-boom/)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 'nested-3'").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'nested-outer-rollback'").get().n, 0)
  assert.equal(lease.assertHeld().epoch, 2)
  assert.equal(lease.commit('after-outer', () => ({ ok: true })).epoch, 2)

  // LifeStore 自己会开 transaction() 的写方法（appendEpisode）可以在 commit 的 fn 里
  // 正常使用：commit 期间临时接到 SAVEPOINT，原子生效，结束后恢复原方法。
  const prototypeTransaction = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(store), 'transaction').value
  const appended = lease.commit('append-episode', () => store.appendEpisode({
    id: 'ep-commit', subjectId: 's1', sessionId: 'sess', turnId: 'turn-1', kind: 'message', role: 'user',
    content: '通过写租约原子追加', createdAt: Date.now(),
  }))
  assert.equal(appended.duplicate, false)
  assert.deepEqual(appended.result, { id: 'ep-commit', inserted: true })
  assert.equal(store.getEpisode('ep-commit').content, '通过写租约原子追加')
  assert.equal(Object.prototype.hasOwnProperty.call(store, 'transaction'), false)
  assert.equal(store.transaction, prototypeTransaction)

  assert.throws(() => lease.commit('append-rollback', () => {
    store.appendEpisode({ id: 'ep-rollback', subjectId: 's1', kind: 'message', content: 'should roll back' })
    throw new Error('rollback-append')
  }), /rollback-append/)
  assert.equal(store.getEpisode('ep-rollback'), undefined)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'append-rollback'").get().n, 0)
  assert.equal(lease.assertHeld().epoch, 2)

  // 裸 DatabaseSync 也可用
  const rawDb = new DatabaseSync(join(dir, 'raw.db'))
  t.after(() => { try { rawDb.close() } catch {} })
  const rawLease = openLease(t, rawDb, { holder: 'raw' })
  rawDb.exec('CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY, note TEXT)')
  await rawLease.acquire()
  const rawReceipt = rawLease.commit('raw-1', () => {
    rawDb.prepare('INSERT INTO probe (id, note) VALUES (1, ?)').run('ok')
    return { n: 1 }
  })
  assert.equal(rawReceipt.duplicate, false)
  assert.equal(rawDb.prepare('SELECT note FROM probe WHERE id = 1').get().note, 'ok')

  assert.throws(() => new WriterLease(null), isCode(CODE.INVALID_STORE))
  assert.throws(() => new WriterLease({}), isCode(CODE.INVALID_STORE))
})

/* ------------------------------------------------------------------ */
/* Cross-process: real child processes on one SQLite file             */
/* ------------------------------------------------------------------ */

const WORKER_SOURCE = `
import { createInterface } from 'node:readline'
import { LifeStore } from __STORE_URL__
import { WriterLease } from __MODULE_URL__

const dbPath = process.argv[1]
const holder = process.argv[2]
const ttlMs = Number(process.argv[3])
const store = new LifeStore(dbPath)
const lease = new WriterLease(store, { holder, ttlMs })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const failure = (error) => ({ ok: false, code: error && error.code ? error.code : 'UNKNOWN', message: String(error && error.message ? error.message : error), details: error && error.details ? error.details : null })
send({ type: 'ready', pid: process.pid })
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const raw of rl) {
  const parts = raw.trim().split(' ').filter(Boolean)
  const command = parts[0]
  if (!command) continue
  try {
    if (command === 'ACQUIRE') {
      try {
        const info = await lease.acquire({ waitMs: Number(parts[1] || 0) })
        send({ type: 'acquired', ok: true, holder: info.holder, epoch: info.epoch, previousEpoch: info.previousEpoch, leaseId: info.leaseId, acquiredAt: info.acquiredAt, expiresAt: info.expiresAt })
      } catch (error) {
        send(Object.assign({ type: 'acquired' }, failure(error)))
      }
    } else if (command === 'RENEW') {
      try {
        const info = lease.renew()
        send({ type: 'renew', ok: true, epoch: info.epoch, expiresAt: info.expiresAt })
      } catch (error) {
        send(Object.assign({ type: 'renew' }, failure(error)))
      }
    } else if (command === 'COMMIT') {
      const key = parts[1]
      try {
        const receipt = lease.commit(key, () => {
          store.addSubject('cp-subject-' + key, 'cp')
          return { key }
        })
        send({ type: 'commit', ok: true, duplicate: receipt.duplicate, commitKey: receipt.commitKey, epoch: receipt.epoch, epochSeq: receipt.epochSeq, result: receipt.result })
      } catch (error) {
        send(Object.assign({ type: 'commit' }, failure(error)))
      }
    } else if (command === 'RELEASE') {
      send({ type: 'release', released: lease.release() })
    } else if (command === 'EXIT') {
      send({ type: 'bye' })
      break
    }
  } catch (error) {
    send(Object.assign({ type: 'error' }, failure(error)))
  }
}
process.exit(0)
`

function spawnWorker(t, { dbPath, holder, ttlMs }) {
  const code = WORKER_SOURCE
    .replace('__STORE_URL__', JSON.stringify(STORE_URL))
    .replace('__MODULE_URL__', JSON.stringify(MODULE_URL))
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, dbPath, holder, String(ttlMs)], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = []
  const buffered = []
  let buffer = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { message = { type: 'raw', line } }
      const waiter = pending.shift()
      if (waiter) waiter.resolve(message)
      else buffered.push(message)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exited = new Promise((resolve) => child.once('exit', (codeArg, signal) => resolve({ code: codeArg, signal })))
  const next = (timeoutMs = 8000) => new Promise((resolve, reject) => {
    if (buffered.length > 0) { resolve(buffered.shift()); return }
    const entry = { resolve: null }
    entry.resolve = (message) => { clearTimeout(timer); resolve(message) }
    const timer = setTimeout(() => {
      const index = pending.indexOf(entry)
      if (index >= 0) pending.splice(index, 1)
      reject(new Error(`worker ${holder} timed out waiting for output; stderr=${stderr}`))
    }, timeoutMs)
    pending.push(entry)
  })
  const send = (line) => child.stdin.write(`${line}\n`)
  const worker = { child, next, send, exited, stderr: () => stderr }
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  return worker
}

async function startWorker(t, dir, holder, ttlMs = 5000) {
  const path = join(dir, 'life.db')
  const worker = spawnWorker(t, { dbPath: path, holder, ttlMs })
  const ready = await worker.next()
  assert.equal(ready.type, 'ready')
  return { worker, path }
}

test('跨进程竞态：多个进程同时抢租约，只有一个成功', async (t) => {
  const dir = makeDir(t)
  const path = join(dir, 'life.db')
  const seed = new LifeStore(path)
  seed.close()

  const workers = []
  for (let i = 0; i < 4; i += 1) {
    const worker = spawnWorker(t, { dbPath: path, holder: `racer-${i}`, ttlMs: 5000 })
    workers.push(worker)
    const ready = await worker.next()
    assert.equal(ready.type, 'ready')
  }
  // 先让所有进程完成建连，再同时发 ACQUIRE，保证是抢锁而不是抢启动
  for (const worker of workers) worker.send('ACQUIRE 0')
  const results = []
  for (const worker of workers) results.push(await worker.next())

  for (const result of results) assert.equal(result.type, 'acquired')
  const winners = results.filter((result) => result.ok)
  const losers = results.filter((result) => !result.ok)
  assert.equal(winners.length, 1)
  assert.equal(losers.length, 3)
  assert.equal(winners[0].epoch, 1)
  for (const loser of losers) {
    assert.equal(loser.code, CODE.LEASE_HELD)
    assert.equal(loser.details.holder, winners[0].holder)
  }

  const db = new DatabaseSync(path)
  t.after(() => { try { db.close() } catch {} })
  const row = db.prepare('SELECT holder, epoch, lease_id FROM writer_lease WHERE slot = 1').get()
  assert.equal(row.holder, winners[0].holder)
  assert.equal(Number(row.epoch), 1)
  assert.equal(row.lease_id, winners[0].leaseId)

  for (const worker of workers) worker.child.kill('SIGKILL')
})

test('跨进程崩溃恢复：SIGKILL 持有者，租约过期后新 writer 以 epoch+1 接管并落账', async (t) => {
  const dir = makeDir(t)
  const path = join(dir, 'life.db')
  const seed = new LifeStore(path)
  seed.close()
  const worker = spawnWorker(t, { dbPath: path, holder: 'crash-victim', ttlMs: 400 })
  assert.equal((await worker.next()).type, 'ready')
  worker.send('ACQUIRE 0')
  const acquired = await worker.next()
  assert.equal(acquired.ok, true)
  assert.equal(acquired.epoch, 1)

  worker.child.kill('SIGKILL')
  const exit = await worker.exited
  assert.equal(exit.signal, 'SIGKILL')

  const store = openStore(t, path)
  const recovery = openLease(t, store, { holder: 'recovery' })
  const lease = await recovery.acquire({ ttlMs: 5000, waitMs: 5000, pollMs: 25 })
  assert.equal(lease.epoch, 2)
  assert.equal(lease.previousEpoch, 1)
  assert.notEqual(lease.leaseId, acquired.leaseId)
  assert.ok(lease.acquiredAt >= acquired.expiresAt, '接管必须发生在旧租约过期之后')
  assert.equal(recovery.inspect().holder, 'recovery')

  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM writer_commits').get().n, 0)
  const receipt = recovery.commit('after-crash', () => ({ recovered: true }))
  assert.equal(receipt.epoch, 2)
  assert.equal(receipt.duplicate, false)
  assert.deepEqual(receipt.result, { recovered: true })
})

test('跨进程旧 epoch 拒绝：过期被接管后旧进程 renew/commit 失败且不落账、release 不破坏新租约', async (t) => {
  const dir = makeDir(t)
  const path = join(dir, 'life.db')
  const seed = new LifeStore(path)
  seed.close()
  const worker = spawnWorker(t, { dbPath: path, holder: 'stale', ttlMs: 300 })
  assert.equal((await worker.next()).type, 'ready')
  worker.send('ACQUIRE 0')
  const acquired = await worker.next()
  assert.equal(acquired.ok, true)
  assert.equal(acquired.epoch, 1)

  const store = openStore(t, path)
  const newWriter = openLease(t, store, { holder: 'new-writer' })
  const lease = await newWriter.acquire({ ttlMs: 5000, waitMs: 5000, pollMs: 25 })
  assert.equal(lease.epoch, 2)
  assert.equal(lease.previousEpoch, 1)
  assert.ok(lease.acquiredAt >= acquired.expiresAt)

  worker.send('RENEW')
  const renew = await worker.next()
  assert.equal(renew.type, 'renew')
  assert.equal(renew.ok, false)
  assert.equal(renew.code, CODE.OLD_EPOCH)

  worker.send('COMMIT stale-key')
  const staleCommit = await worker.next()
  assert.equal(staleCommit.type, 'commit')
  assert.equal(staleCommit.ok, false)
  assert.equal(staleCommit.code, CODE.OLD_EPOCH)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'stale-key'").get().n, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 'cp-subject-stale-key'").get().n, 0)

  worker.send('RELEASE')
  const staleRelease = await worker.next()
  assert.equal(staleRelease.released, false)

  // 新 writer 的租约没有被旧进程的 release 破坏
  newWriter.assertHeld()
  const fresh = newWriter.commit('fresh-key', () => ({ fresh: true }))
  assert.equal(fresh.epoch, 2)
  assert.equal(fresh.duplicate, false)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE epoch = 1").get().n, 0)
  worker.child.kill('SIGKILL')
})

test('跨进程唯一提交：同 key 在后续 epoch 只回放、不重复执行', async (t) => {
  const dir = makeDir(t)
  const path = join(dir, 'life.db')
  const seed = new LifeStore(path)
  seed.close()
  const worker = spawnWorker(t, { dbPath: path, holder: 'first-writer', ttlMs: 5000 })
  assert.equal((await worker.next()).type, 'ready')
  worker.send('ACQUIRE 0')
  const acquired = await worker.next()
  assert.equal(acquired.ok, true)
  worker.send('COMMIT shared-key')
  const committed = await worker.next()
  assert.equal(committed.ok, true)
  assert.equal(committed.duplicate, false)
  assert.equal(committed.epoch, 1)
  assert.equal(committed.epochSeq, 1)
  worker.send('RELEASE')
  assert.equal((await worker.next()).released, true)
  worker.send('EXIT')
  assert.equal((await worker.next()).type, 'bye')
  await worker.exited

  const store = openStore(t, path)
  const next = openLease(t, store, { holder: 'second-writer' })
  const lease = await next.acquire({ ttlMs: 5000 })
  assert.equal(lease.epoch, 2)
  assert.equal(lease.previousEpoch, 1)

  let fnCalls = 0
  const replay = next.commit('shared-key', () => {
    fnCalls += 1
    store.addSubject('should-not-appear', 'x')
    return { key: 'replay' }
  })
  assert.equal(replay.duplicate, true)
  assert.equal(replay.epoch, 1) // 首次提交的 epoch
  assert.equal(replay.epochSeq, 1)
  assert.deepEqual(replay.result, { key: 'shared-key' })
  assert.equal(fnCalls, 0)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM writer_commits WHERE commit_key = 'shared-key'").get().n, 1)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE id = 'should-not-appear'").get().n, 0)

  const fresh = next.commit('second-key', () => ({ fresh: 2 }))
  assert.equal(fresh.duplicate, false)
  assert.equal(fresh.epoch, 2)
  assert.equal(fresh.epochSeq, 1) // 新 epoch 的 epoch_seq 从 1 重新开始
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM writer_commits WHERE epoch = 2').get().n, 1)
})
