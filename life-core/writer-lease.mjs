/**
 * FR-02 / P4 C-08 收尾：跨进程单活写租约 + epoch fencing。
 *
 * 背景：`SingleWriter` 只在进程内串行；DSH web、life-ui、capture 可能是多个
 * 进程同时打开同一个 life.db。本模块在同一个 SQLite 文件里维护一行
 * `writer_lease`（单例）+ 一张 `writer_commits`（唯一提交账），用 SQLite
 * 的 `BEGIN IMMEDIATE` + 条件 UPDATE 做跨进程 CAS，不引入新的锁文件或外部
 * 依赖，也不改动既有的 `LifeStore` / `SingleWriter`。
 *
 * 约定：
 *  - 单活 writer：任一时刻最多一个 lease 处于有效期内；`acquire()` 在旧租约
 *    过期/释放后才会成功，并且每次成功都把 epoch 单调 +1。过期租约天然构成
 *    崩溃恢复：持有者进程被杀后无需清理，等 expires_at 过去即可接管。
 *  - 旧 epoch / 旧 lease 拒绝：`renew` / `commit` / `assertHeld` / `submit`
 *    每次都会读库比对 epoch + lease_id + expires_at；被接管的旧持有者得到
 *    `OLD_EPOCH`，同 epoch 但 lease_id 不匹配得到 `LEASE_LOST`，过期得到
 *    `LEASE_EXPIRED`。这些走数据库条件更新，不信任进程内的“我还持有”状态。
 *  - 唯一提交 / CAS：`commit(key, fn)` 在单个 `BEGIN IMMEDIATE` 事务里做
 *    “租约校验 + commit_seq CAS 递增 + 同步业务写入 + 唯一提交记录”。同一个
 *    key 只会落一次；重复提交直接回放第一次的结果，不会再次执行 fn。由此
 *    “租约仍有效”与“写入 + 提交记录”原子生效，旧 writer 不可能在新 writer
 *    接管后落账。
 *  - `submit(task)` / `runOnce(key, task)` 与 `SingleWriter` 同形（默认内部
 *    持有一个 `SingleWriter`，也可以用 `options.writer` 注入已有的队列），
 *    在任务执行前后各做一次 fencing。异步任务里真正的写库请调用
 *    `commit()`（或交给 `commit`），只用 `submit` 无法把异步任务与 SQLite
 *    事务封在一起；若任务里已经成功 `commit`，事后的 fencing 失败不会把已
 *    原子的提交误报为失败。
 *  - `commit` 的 fn 必须是同步函数：它运行在同一个 SQLite 事务里，返回
 *    Promise 会被拒绝（`ASYNC_COMMIT_UNSUPPORTED`）并回滚。fn 里可以正常
 *    调用 `LifeStore.appendEpisode` 这类自己会开 `transaction()` 的方法：
 *    commit 期间会把实例上的 `store.transaction` 临时接到 SAVEPOINT（fn 返回
 *    后立刻恢复原方法），因此外层仍是同一个原子事务，无需修改 LifeStore 模块。
 *  - 在调用方已经打开的 SQLite 事务里调用 commit/acquire/renew/release 时，
 *    本模块用 SAVEPOINT 加入该事务；最终是否落库由外层事务提交/回滚决定。
 *
 * 接口适配：
 *  - 第一个参数是 `LifeStore`（使用其公开的 `.db`，不调用/不修改任何既有
 *    方法）、裸 `DatabaseSync`、`{ db }` 或者数据库路径字符串。
 *  - `options.now` 可注入时钟（默认 `Date.now`），便于测试过期/续期；
 *    跨进程时假定同一台机器的墙上时钟一致。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'
import { SingleWriter } from './single-writer.mjs'

export const WRITER_LEASE_CODES = Object.freeze({
  INVALID_STORE: 'INVALID_STORE',
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  CLOSED: 'CLOSED',
  NOT_HELD: 'NOT_HELD',
  ALREADY_HELD: 'ALREADY_HELD',
  LEASE_HELD: 'LEASE_HELD',
  LEASE_LOST: 'LEASE_LOST',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  OLD_EPOCH: 'OLD_EPOCH',
  EPOCH_MISMATCH: 'EPOCH_MISMATCH',
  COMMIT_KEY_REQUIRED: 'COMMIT_KEY_REQUIRED',
  ASYNC_COMMIT_UNSUPPORTED: 'ASYNC_COMMIT_UNSUPPORTED',
  BUSY: 'BUSY',
})

export class WriterLeaseError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'WriterLeaseError'
    this.code = code
    this.details = details
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS writer_lease (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  epoch INTEGER NOT NULL,
  lease_id TEXT NOT NULL,
  holder TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ttl_ms INTEGER NOT NULL,
  commit_seq INTEGER NOT NULL DEFAULT 0,
  released_at INTEGER
);
CREATE TABLE IF NOT EXISTS writer_commits (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  commit_key TEXT NOT NULL UNIQUE,
  epoch INTEGER NOT NULL,
  epoch_seq INTEGER NOT NULL,
  lease_id TEXT NOT NULL,
  holder TEXT NOT NULL,
  committed_at INTEGER NOT NULL,
  result_json TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_writer_commits_epoch_seq
  ON writer_commits (epoch, epoch_seq);
`

const LOSS_CODES = new Set([
  WRITER_LEASE_CODES.LEASE_LOST,
  WRITER_LEASE_CODES.LEASE_EXPIRED,
  WRITER_LEASE_CODES.OLD_EPOCH,
])

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(SLEEP_CELL, 0, 0, ms)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function requirePositiveInt(value, name) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) {
    throw new WriterLeaseError(WRITER_LEASE_CODES.INVALID_OPTIONS, `${name} must be a positive number`, { [name]: value })
  }
  return Math.floor(n)
}

function isBusyError(error) {
  if (!error) return false
  const errcode = Number(error.errcode ?? NaN)
  if (errcode === 5 || errcode === 6) return true
  const message = String(error.message ?? '')
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)
}

function resolveDatabase(store) {
  if (typeof store === 'string' && store.length > 0) {
    const db = new DatabaseSync(store)
    try { db.exec('PRAGMA journal_mode=WAL') } catch {}
    try { db.exec('PRAGMA synchronous=NORMAL') } catch {}
    return { db, owned: true, path: store }
  }
  if (store && store.db && typeof store.db.exec === 'function') {
    return { db: store.db, owned: false, path: typeof store.path === 'string' ? store.path : null }
  }
  if (store && typeof store.exec === 'function') {
    return { db: store, owned: false, path: null }
  }
  throw new WriterLeaseError(
    WRITER_LEASE_CODES.INVALID_STORE,
    'WriterLease requires a LifeStore ({ db }), a DatabaseSync, or a database file path',
  )
}

function safeStringify(value) {
  if (value === undefined) return 'null'
  try { return JSON.stringify(value) } catch { return 'null' }
}

function parseResult(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  try { return JSON.parse(text) } catch { return null }
}

export class WriterLease {
  constructor(store, options = {}) {
    const { db, owned, path } = resolveDatabase(store)
    this.db = db
    this.ownsDb = owned
    this.path = path
    this.store = store && typeof store === 'object' && typeof store.transaction === 'function' ? store : null
    this.adaptStoreTransactions = options.adaptStoreTransactions !== false
    this.holder = typeof options.holder === 'string' && options.holder.length > 0
      ? options.holder
      : `writer:${process.pid}:${randomUUID().slice(0, 8)}`
    this.defaultTtlMs = positiveInt(options.ttlMs, 30_000)
    this.busyTimeoutMs = positiveInt(options.busyTimeoutMs, 5_000)
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.writer = options.writer ?? new SingleWriter()
    this.leaseId = null
    this.epoch = 0
    this.acquiredAt = 0
    this.heartbeatAt = 0
    this.expiresAt = 0
    this.ttlMsActive = this.defaultTtlMs
    this.commitCount = 0
    this.lostError = null
    this.closed = false
    this._timer = null
    this._savepointSeq = 0
    this._setupSchema()
  }

  /** 本实例当前是否保有一份（进程内认为）有效的租约。真正的判定以库为准。 */
  get held() {
    return Boolean(this.leaseId) && !this.lostError
  }

  /** 最近一次失租的原因（用于可观测性，不改变 fencing 行为）。 */
  get lost() {
    return this.lostError
  }

  _setupSchema() {
    const deadline = performance.now() + this.busyTimeoutMs
    for (;;) {
      try {
        this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
        this.db.exec(SCHEMA)
        return
      } catch (error) {
        if (isBusyError(error) && performance.now() < deadline) { sleepSync(10); continue }
        if (isBusyError(error)) throw new WriterLeaseError(WRITER_LEASE_CODES.BUSY, 'database stayed locked while initializing writer lease tables', { cause: String(error?.message ?? error) })
        throw error
      }
    }
  }

  _assertOpen() {
    if (this.closed) throw new WriterLeaseError(WRITER_LEASE_CODES.CLOSED, 'writer lease is closed')
  }

  _immediate(fn) {
    this._assertOpen()
    // 调用方已经打开事务时加入它（SAVEPOINT），否则自己拿写锁。
    if (this.db.isTransaction) return this._savepoint(fn)
    const deadline = performance.now() + this.busyTimeoutMs
    for (;;) {
      try { this.db.exec('BEGIN IMMEDIATE'); break } catch (error) {
        if (isBusyError(error) && performance.now() < deadline) { sleepSync(10); continue }
        if (isBusyError(error)) throw new WriterLeaseError(WRITER_LEASE_CODES.BUSY, 'database stayed locked while starting a write transaction', { cause: String(error?.message ?? error) })
        throw error
      }
    }
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  _savepoint(fn) {
    const name = `wl_sp_${++this._savepointSeq}`
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const result = fn()
      this.db.exec(`RELEASE ${name}`)
      return result
    } catch (error) {
      try { this.db.exec(`ROLLBACK TO ${name}`); this.db.exec(`RELEASE ${name}`) } catch {}
      throw error
    }
  }

  /**
   * 在 commit 的 fn 执行期间，把 LifeStore 实例上的 `transaction()` 临时接到
   * SAVEPOINT：LifeStore.appendEpisode/updateEpisode/... 内部会调
   * `this.transaction(...)`，若不接进来会在外层事务里再次 BEGIN 而失败。
   * 只改这一个实例、只在同步 fn 期间生效，fn 结束（含抛错）立即恢复原方法。
   */
  _runMutation(fn) {
    const store = this.store
    if (!this.adaptStoreTransactions || !store) return fn()
    const original = store.transaction
    if (typeof original !== 'function') return fn()
    const hadOwn = Object.prototype.hasOwnProperty.call(store, 'transaction')
    store.transaction = (inner) => {
      if (typeof inner !== 'function') return original.call(store, inner)
      return this._savepoint(inner)
    }
    try {
      return fn()
    } finally {
      if (hadOwn) store.transaction = original
      else delete store.transaction
    }
  }

  _readLease() {
    return this.db.prepare(
      'SELECT epoch, lease_id, holder, acquired_at, heartbeat_at, expires_at, ttl_ms, commit_seq, released_at FROM writer_lease WHERE slot = 1',
    ).get() ?? null
  }

  /**
   * 给出当前 DB 行相对 (epoch, this.leaseId) 的 fencing 结论：通过时返回 null，
   * 否则返回带具体 code 的 WriterLeaseError。优先级：旧 epoch > 未持有 > 租约
   * 不符 > 过期，保证被接管的旧 writer 总能拿到 OLD_EPOCH。
   */
  _fenceError(row, epoch, now) {
    if (!row || row.lease_id === '') {
      return new WriterLeaseError(WRITER_LEASE_CODES.LEASE_LOST, 'writer lease is not held', { epoch })
    }
    const currentEpoch = Number(row.epoch)
    if (currentEpoch > epoch) {
      return new WriterLeaseError(
        WRITER_LEASE_CODES.OLD_EPOCH,
        `epoch ${epoch} is stale; current epoch is ${currentEpoch}`,
        { epoch, currentEpoch, holder: row.holder },
      )
    }
    if (currentEpoch < epoch) {
      return new WriterLeaseError(
        WRITER_LEASE_CODES.EPOCH_MISMATCH,
        `epoch ${epoch} is ahead of current epoch ${currentEpoch}`,
        { epoch, currentEpoch },
      )
    }
    if (row.lease_id !== this.leaseId) {
      return new WriterLeaseError(
        WRITER_LEASE_CODES.LEASE_LOST,
        'lease id does not match the active writer lease',
        { epoch, currentEpoch, holder: row.holder },
      )
    }
    if (Number(row.expires_at) <= now) {
      return new WriterLeaseError(
        WRITER_LEASE_CODES.LEASE_EXPIRED,
        `writer lease expired at ${row.expires_at}`,
        { epoch, currentEpoch, expiresAt: Number(row.expires_at), now },
      )
    }
    return null
  }

  _markLost(error) {
    this.lostError = error
    this.stopAutoRenew()
  }

  _checkFence(epoch) {
    this._assertOpen()
    if (!this.leaseId) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.NOT_HELD, 'writer lease has not been acquired', { epoch })
    }
    const row = this._readLease()
    const error = this._fenceError(row, epoch, this.now())
    if (error) {
      if (LOSS_CODES.has(error.code) && epoch === this.epoch) this._markLost(error)
      throw error
    }
    return row
  }

  _tryAcquire(holder, ttlMs) {
    const leaseId = randomUUID()
    return this._immediate(() => {
      const now = this.now()
      const row = this._readLease()
      if (row && row.lease_id !== '' && Number(row.expires_at) > now) {
        return {
          ok: false,
          code: WRITER_LEASE_CODES.LEASE_HELD,
          holder: row.holder,
          epoch: Number(row.epoch),
          expiresAt: Number(row.expires_at),
        }
      }
      const previousEpoch = row ? Number(row.epoch) : 0
      const epoch = previousEpoch + 1
      const expiresAt = now + ttlMs
      if (row) {
        this.db.prepare(
          `UPDATE writer_lease SET epoch = ?, lease_id = ?, holder = ?, acquired_at = ?, heartbeat_at = ?,
             expires_at = ?, ttl_ms = ?, commit_seq = 0, released_at = NULL WHERE slot = 1`,
        ).run(epoch, leaseId, holder, now, now, expiresAt, ttlMs)
      } else {
        this.db.prepare(
          `INSERT INTO writer_lease (slot, epoch, lease_id, holder, acquired_at, heartbeat_at, expires_at, ttl_ms, commit_seq, released_at)
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
        ).run(epoch, leaseId, holder, now, now, expiresAt, ttlMs)
      }
      return {
        ok: true,
        lease: { holder, epoch, leaseId, acquiredAt: now, heartbeatAt: now, expiresAt, ttlMs, previousEpoch },
      }
    })
  }

  /**
   * 取租约。默认不等待；传 `waitMs` 会在旧租约过期或被释放后自动重试。
   * 跨进程互斥：同一时刻只有一个调用者能拿到 ok；其余得到 LEASE_HELD。
   */
  async acquire(options = {}) {
    this._assertOpen()
    if (this.held) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.ALREADY_HELD, 'this WriterLease instance already holds a lease', {
        holder: this.holder, epoch: this.epoch,
      })
    }
    const holder = typeof options.holder === 'string' && options.holder.length > 0 ? options.holder : this.holder
    const ttlMs = options.ttlMs === undefined ? this.defaultTtlMs : requirePositiveInt(options.ttlMs, 'ttlMs')
    const waitMs = Number.isFinite(Number(options.waitMs)) ? Math.max(0, Number(options.waitMs)) : 0
    const pollMs = positiveInt(options.pollMs, 25)
    const startedAt = performance.now()

    for (;;) {
      const attempt = this._tryAcquire(holder, ttlMs)
      if (attempt.ok) {
        const lease = attempt.lease
        this.holder = lease.holder
        this.leaseId = lease.leaseId
        this.epoch = lease.epoch
        this.acquiredAt = lease.acquiredAt
        this.heartbeatAt = lease.heartbeatAt
        this.expiresAt = lease.expiresAt
        this.ttlMsActive = ttlMs
        this.commitCount = 0
        this.lostError = null
        if (options.autoRenew) this.startAutoRenew(options.renewIntervalMs)
        return lease
      }
      if (attempt.code !== WRITER_LEASE_CODES.LEASE_HELD) {
        throw new WriterLeaseError(attempt.code, 'could not acquire writer lease', { holder: attempt.holder, epoch: attempt.epoch })
      }
      const remaining = waitMs - (performance.now() - startedAt)
      if (remaining <= 0) {
        throw new WriterLeaseError(
          WRITER_LEASE_CODES.LEASE_HELD,
          `writer lease is held by ${attempt.holder} (epoch ${attempt.epoch}) until ${attempt.expiresAt}`,
          { holder: attempt.holder, epoch: attempt.epoch, expiresAt: attempt.expiresAt },
        )
      }
      await delay(Math.min(pollMs, remaining))
    }
  }

  /**
   * 续期：条件 UPDATE + 读回判定（CAS）。租约已过期/被接管/lease_id 不符都会
   * 抛错，并在本实例上记为失租（之后的 renew/commit/submit 继续被拒绝）。
   */
  renew(options = {}) {
    this._assertOpen()
    if (!this.leaseId) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.NOT_HELD, 'writer lease has not been acquired')
    }
    const ttlMs = options.ttlMs === undefined ? this.ttlMsActive : requirePositiveInt(options.ttlMs, 'ttlMs')
    const epoch = this.epoch
    try {
      const result = this._immediate(() => {
        const now = this.now()
        const row = this._readLease()
        const error = this._fenceError(row, epoch, now)
        if (error) throw error
        const expiresAt = now + ttlMs
        const changes = this.db.prepare(
          `UPDATE writer_lease SET heartbeat_at = ?, expires_at = ?, ttl_ms = ?
           WHERE slot = 1 AND lease_id = ? AND epoch = ? AND expires_at > ?`,
        ).run(now, expiresAt, ttlMs, this.leaseId, epoch, now).changes
        if (Number(changes) !== 1) {
          throw this._fenceError(this._readLease(), epoch, now)
            ?? new WriterLeaseError(WRITER_LEASE_CODES.LEASE_LOST, 'renewal CAS failed', { epoch })
        }
        return { now, expiresAt }
      })
      this.heartbeatAt = result.now
      this.expiresAt = result.expiresAt
      this.ttlMsActive = ttlMs
      return {
        holder: this.holder,
        epoch,
        leaseId: this.leaseId,
        heartbeatAt: this.heartbeatAt,
        expiresAt: this.expiresAt,
        ttlMs,
      }
    } catch (error) {
      if (error instanceof WriterLeaseError && LOSS_CODES.has(error.code) && epoch === this.epoch) this._markLost(error)
      throw error
    }
  }

  /**
   * 释放当前租约（条件 UPDATE，只清自己那一行）。已被接管时返回 false 且
   * 不触碰新持有者的行。无论 DB 条件是否命中，本地都回到未持有状态。
   */
  release() {
    if (this.closed) return false
    if (!this.leaseId) return false
    const leaseId = this.leaseId
    const epoch = this.epoch
    try {
      return this._immediate(() => {
        const now = this.now()
        const changes = this.db.prepare(
          `UPDATE writer_lease SET lease_id = '', holder = '', expires_at = 0, heartbeat_at = ?, released_at = ?
           WHERE slot = 1 AND lease_id = ? AND epoch = ?`,
        ).run(now, now, leaseId, epoch).changes
        return Number(changes) === 1
      })
    } finally {
      this.leaseId = null
      this.lostError = null
      this.stopAutoRenew()
    }
  }

  /**
   * 校验当前租约是否仍然有效。可传 `epoch` 校验某个旧 token：旧 epoch 会得到
   * OLD_EPOCH，同 epoch 但 lease 不符得到 LEASE_LOST，过期得到 LEASE_EXPIRED。
   */
  assertHeld(options = {}) {
    this._assertOpen()
    if (!this.leaseId) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.NOT_HELD, 'writer lease has not been acquired')
    }
    const epoch = options.epoch === undefined || options.epoch === null ? this.epoch : Number(options.epoch)
    if (!Number.isInteger(epoch) || epoch <= 0) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.INVALID_OPTIONS, 'epoch must be a positive integer', { epoch: options.epoch })
    }
    const row = this._checkFence(epoch)
    return {
      holder: this.holder,
      epoch: Number(row.epoch),
      currentEpoch: Number(row.epoch),
      leaseId: this.leaseId,
      expiresAt: Number(row.expires_at),
      commitSeq: Number(row.commit_seq),
    }
  }

  /** 当前库里的 epoch（没有租约行时为 0）。 */
  currentEpoch() {
    this._assertOpen()
    const row = this._readLease()
    return row ? Number(row.epoch) : 0
  }

  /** 某个 epoch 是否仍是库里的当前 epoch（不判断是否过期）。 */
  isCurrentEpoch(epoch) {
    this._assertOpen()
    const row = this._readLease()
    return Boolean(row) && Number(row.epoch) === Number(epoch)
  }

  /** 只读快照：库里的租约行 + 本实例状态，便于 UI/排障。 */
  inspect() {
    this._assertOpen()
    const row = this._readLease()
    const now = this.now()
    if (!row) {
      return { exists: false, epoch: 0, active: false, held: false, local: { holder: this.holder, epoch: this.epoch, leaseId: this.leaseId } }
    }
    return {
      exists: true,
      epoch: Number(row.epoch),
      leaseId: row.lease_id,
      holder: row.holder,
      acquiredAt: Number(row.acquired_at),
      heartbeatAt: Number(row.heartbeat_at),
      expiresAt: Number(row.expires_at),
      ttlMs: Number(row.ttl_ms),
      commitSeq: Number(row.commit_seq),
      releasedAt: row.released_at ?? null,
      active: row.lease_id !== '' && Number(row.expires_at) > now,
      held: this.held && row.lease_id === this.leaseId && Number(row.epoch) === this.epoch,
      local: { holder: this.holder, epoch: this.epoch, leaseId: this.leaseId, lost: this.lostError?.code ?? null },
    }
  }

  /**
   * 原子提交：同一个 `BEGIN IMMEDIATE` 事务里完成
   *   (1) 校验 lease/epoch/expiry 仍是当前有效租约；
   *   (2) 同 key 已提交则直接回放原结果（duplicate: true，不执行 fn）；
   *   (3) 条件 UPDATE 递增 commit_seq（CAS），并要求命中一行；
   *   (4) 同步执行 fn（业务写入）；
   *   (5) 插入唯一提交记录 (commit_key UNIQUE, (epoch, epoch_seq) UNIQUE)。
   * fn 抛错则整体回滚，租约不受影响，可用同 key 重试。
   */
  commit(commitKey, fn, options = {}) {
    this._assertOpen()
    if (!this.leaseId) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.NOT_HELD, 'writer lease has not been acquired')
    }
    if (typeof commitKey !== 'string' || commitKey.length === 0) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.COMMIT_KEY_REQUIRED, 'commit() requires a non-empty idempotency key')
    }
    if (typeof fn !== 'function') {
      throw new WriterLeaseError(WRITER_LEASE_CODES.INVALID_OPTIONS, 'commit() requires a synchronous function')
    }
    if (fn.constructor?.name === 'AsyncFunction') {
      throw new WriterLeaseError(
        WRITER_LEASE_CODES.ASYNC_COMMIT_UNSUPPORTED,
        'commit() runs inside a SQLite transaction and requires a synchronous fn; use submit() for async work',
      )
    }
    const epoch = options.epoch === undefined || options.epoch === null ? this.epoch : Number(options.epoch)
    if (!Number.isInteger(epoch) || epoch <= 0) {
      throw new WriterLeaseError(WRITER_LEASE_CODES.INVALID_OPTIONS, 'epoch must be a positive integer', { epoch: options.epoch })
    }

    const receipt = this._immediate(() => {
      const now = this.now()
      const row = this._readLease()
      const error = this._fenceError(row, epoch, now)
      if (error) {
        if (LOSS_CODES.has(error.code) && epoch === this.epoch) this._markLost(error)
        throw error
      }
      const existing = this.db.prepare(
        'SELECT seq, commit_key, epoch, epoch_seq, lease_id, holder, committed_at, result_json FROM writer_commits WHERE commit_key = ?',
      ).get(commitKey)
      if (existing) {
        return {
          ok: true,
          duplicate: true,
          commitKey: existing.commit_key,
          seq: Number(existing.seq),
          epoch: Number(existing.epoch),
          epochSeq: Number(existing.epoch_seq),
          leaseId: existing.lease_id,
          holder: existing.holder,
          committedAt: Number(existing.committed_at),
          result: parseResult(existing.result_json),
          currentEpoch: Number(row.epoch),
          commitSeq: Number(row.commit_seq),
        }
      }
      const epochSeq = Number(row.commit_seq) + 1
      const expiresAt = now + this.ttlMsActive
      const changes = this.db.prepare(
        `UPDATE writer_lease SET commit_seq = ?, heartbeat_at = ?, expires_at = ?, ttl_ms = ?
         WHERE slot = 1 AND lease_id = ? AND epoch = ? AND expires_at > ?`,
      ).run(epochSeq, now, expiresAt, this.ttlMsActive, this.leaseId, epoch, now).changes
      if (Number(changes) !== 1) {
        throw this._fenceError(this._readLease(), epoch, now)
          ?? new WriterLeaseError(WRITER_LEASE_CODES.LEASE_LOST, 'commit CAS failed', { epoch })
      }
      const result = this._runMutation(() => fn())
      if (result && typeof result.then === 'function') {
        throw new WriterLeaseError(
          WRITER_LEASE_CODES.ASYNC_COMMIT_UNSUPPORTED,
          'commit() runs inside a SQLite transaction and requires a synchronous fn; use submit() for async work',
        )
      }
      const committedAt = this.now()
      const info = this.db.prepare(
        `INSERT INTO writer_commits (commit_key, epoch, epoch_seq, lease_id, holder, committed_at, result_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(commitKey, epoch, epochSeq, this.leaseId, this.holder, committedAt, safeStringify(result))
      return {
        ok: true,
        duplicate: false,
        commitKey,
        seq: Number(info.lastInsertRowid),
        epoch,
        epochSeq,
        leaseId: this.leaseId,
        holder: this.holder,
        committedAt,
        result,
        currentEpoch: epoch,
        commitSeq: epochSeq,
        heartbeatAt: now,
        expiresAt,
      }
    })

    if (!receipt.duplicate) {
      this.heartbeatAt = receipt.heartbeatAt
      this.expiresAt = receipt.expiresAt
      this.commitCount += 1
    }
    const { heartbeatAt, expiresAt, ...visible } = receipt
    return visible
  }

  /**
   * 与 `SingleWriter.submit` 同形：任务通过内部 SingleWriter 串行执行，执行前
   * 后都做 fencing。任务里若已经通过本实例 `commit()` 原子落账，事后不再用
   * 过期结果否定这次提交（commit 本身已经过 CAS 校验）。
   */
  submit(task, options = {}) {
    if (this.closed) return Promise.reject(new WriterLeaseError(WRITER_LEASE_CODES.CLOSED, 'writer lease is closed'))
    if (typeof task !== 'function') return Promise.reject(new WriterLeaseError(WRITER_LEASE_CODES.INVALID_OPTIONS, 'task must be a function'))
    if (!this.leaseId) return Promise.reject(new WriterLeaseError(WRITER_LEASE_CODES.NOT_HELD, 'writer lease has not been acquired'))
    const epoch = options.epoch === undefined || options.epoch === null ? this.epoch : Number(options.epoch)
    if (!Number.isInteger(epoch) || epoch <= 0) {
      return Promise.reject(new WriterLeaseError(WRITER_LEASE_CODES.INVALID_OPTIONS, 'epoch must be a positive integer', { epoch: options.epoch }))
    }
    try {
      this._checkFence(epoch)
    } catch (error) {
      return Promise.reject(error)
    }
    const run = async () => {
      this._checkFence(epoch)
      const commitsBefore = this.commitCount
      const result = await task({ lease: this, epoch })
      if (this.commitCount === commitsBefore) this._checkFence(epoch)
      return result
    }
    const key = typeof options.idempotencyKey === 'string' && options.idempotencyKey.length > 0
      ? `${this.leaseId}::${options.idempotencyKey}`
      : null
    return key ? this.writer.runOnce(key, run) : this.writer.submit(run)
  }

  /** 与 `SingleWriter.runOnce` 同形：同一 idempotencyKey 的在途任务只执行一次。 */
  runOnce(key, task, options = {}) {
    if (typeof key !== 'string' || key.length === 0) {
      return Promise.reject(new WriterLeaseError(WRITER_LEASE_CODES.INVALID_OPTIONS, 'runOnce() requires a non-empty idempotency key'))
    }
    return this.submit(task, { ...options, idempotencyKey: key })
  }

  /** 后台定时续期；续期失败自动停表并记录 lostError。默认不启用（测试可控）。 */
  startAutoRenew(intervalMs) {
    this._assertOpen()
    if (!this.leaseId) throw new WriterLeaseError(WRITER_LEASE_CODES.NOT_HELD, 'writer lease has not been acquired')
    const interval = intervalMs === undefined || intervalMs === null
      ? Math.max(10, Math.floor(this.ttlMsActive / 3))
      : requirePositiveInt(intervalMs, 'renewIntervalMs')
    this.stopAutoRenew()
    this._timer = setInterval(() => {
      try { this.renew() } catch (error) {
        this.lostError = error
        this.stopAutoRenew()
      }
    }, interval)
    this._timer.unref?.()
    return this
  }

  stopAutoRenew() {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
    return this
  }

  /** 停表、尽力释放（失败也不抛）、关闭自有连接。可重复调用。 */
  close() {
    if (this.closed) return
    this.stopAutoRenew()
    if (this.leaseId) {
      try { this.release() } catch { this.leaseId = null; this.lostError = null }
    }
    this.closed = true
    if (this.ownsDb) {
      try { this.db.close() } catch {}
    }
  }
}

/* ------------------------------------------------------------------ */
/* 租约降级告警（审计一般项）与退出信号主动释放                         */
/* ------------------------------------------------------------------ */

export const WRITER_LEASE_UNAVAILABLE_SUSTAINED = 'WRITER_LEASE_UNAVAILABLE_SUSTAINED'

/**
 * 内存滑窗告警：`writer-lease-unavailable` 在窗口内达到阈值时返回一条告警描述
 * （供调用方写更醒目的 `capture/alert` 事件），随后的 `cooldownMs`（默认一个
 * 窗口）内不重复告警。`now` 可注入，便于测试。
 */
export class LeaseUnavailableAlertTracker {
  constructor({
    threshold = 3,
    windowMs = 5 * 60 * 1000,
    cooldownMs = null,
    now = () => Date.now(),
    code = WRITER_LEASE_UNAVAILABLE_SUSTAINED,
  } = {}) {
    this.threshold = positiveInt(threshold, 3)
    this.windowMs = positiveInt(windowMs, 5 * 60 * 1000)
    this.cooldownMs = cooldownMs === null || cooldownMs === undefined
      ? this.windowMs
      : positiveInt(cooldownMs, this.windowMs)
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.code = code
    this.events = []
    this.lastAlertAt = null
  }

  /** Record one unavailable event at `at`; returns the alert descriptor or null. */
  record(at = this.now()) {
    const now = Number(at)
    const cutoff = now - this.windowMs
    this.events = this.events.filter((t) => t > cutoff)
    this.events.push(now)
    if (this.events.length < this.threshold) return null
    if (this.lastAlertAt !== null && now - this.lastAlertAt < this.cooldownMs) return null
    this.lastAlertAt = now
    return {
      code: this.code,
      count: this.events.length,
      threshold: this.threshold,
      window: this.windowMs,
      windowMs: this.windowMs,
      at: now,
    }
  }

  /** Number of events currently inside the window (not pruned by time). */
  get count() {
    return this.events.length
  }
}

/**
 * 进程收到退出信号（SIGTERM / SIGINT）时主动释放仍然持有的 writer lease，
 * 重启就不必等 TTL（默认 15s）。它 **不** 调 `process.exit`：宿主若注册了
 * 自己的优雅退出监听器，继续由宿主决定退出流程；仅当本模块是唯一监听者时，
 * 释放后把信号重新按默认处置抛出（等价于没有我们时的行为）。
 *
 * `getLeases()` 返回带 `release()` 或 `close()` 的租约集合；返回 dispose 函数
 * 用于移除监听（测试注入 fake target 时使用；真实 process 上只安装一次）。
 */
export function installSignalLeaseRelease({
  getLeases,
  target = process,
  signals = ['SIGTERM', 'SIGINT'],
  onError = () => {},
} = {}) {
  const list = Array.isArray(signals)
    ? signals.filter((signal) => typeof signal === 'string' && signal.length > 0)
    : []
  const handleSignal = (signal) => {
    let leases = []
    try {
      const value = typeof getLeases === 'function' ? getLeases() : []
      leases = value && typeof value[Symbol.iterator] === 'function' ? [...value] : (Array.isArray(value) ? value : [])
    } catch (error) {
      try { onError(error) } catch {}
    }
    for (const lease of leases) {
      try {
        if (typeof lease?.release === 'function') lease.release()
        else if (typeof lease?.close === 'function') lease.close()
      } catch (error) {
        try { onError(error) } catch {}
      }
    }
    // Keep the default termination behaviour when nothing else listens for
    // THIS signal: remove our own listener and re-raise with default
    // disposition. Other signals are left alone.
    let remaining = 0
    try {
      remaining = typeof target.listenerCount === 'function' ? target.listenerCount(signal) : 0
    } catch {}
    if (remaining === 1) {
      const entry = registered.find((item) => item.signal === signal)
      if (entry) {
        try { target.removeListener?.(signal, entry.listener) } catch {}
      }
      if (typeof target.kill === 'function') {
        try { target.kill(target.pid, signal) } catch (error) { try { onError(error) } catch {} }
      }
    }
  }
  const registered = []
  for (const signal of list) {
    if (typeof target.on === 'function') {
      const listener = () => handleSignal(signal)
      target.on(signal, listener)
      registered.push({ signal, listener })
    }
  }
  return function dispose() {
    for (const { signal, listener } of registered.splice(0)) {
      try { target.removeListener?.(signal, listener) } catch {}
    }
  }
}
