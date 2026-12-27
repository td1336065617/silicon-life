/**
 * Phase 3 一般项加固（capture 层）：
 *  - FIRST_DAY_DISCLOSURE provider-v4：补充供应商留存/训练条款 unknown 与
 *    legacy bootstrap gap 说明；
 *  - 日志轮转（events.ndjson → .1 → .2 → .3）+ 0600/0700 权限；
 *  - 容量保留上限 prune（启动 + 编码后），保护 pending retry 候选与最新
 *    state version，不删 episodes/diary；
 *  - 预算闸门在 capture 的 encode 路径生效（maxCalls=0 时不调模型、不写候选）；
 *  - 补写日上限 0 时跳过日记并记 capture/diary-backfill-cap；
 *  - 持续 writer-lease-unavailable 触发 capture/alert；
 *  - SIGTERM 经注入的 signalTarget 释放活跃 capture 租约。
 * 所有 fixture 都在 mkdtemp 目录内，不触碰真实 ~/.dsh/life。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { WriterLease } from '../life-core/writer-lease.mjs'
import {
  FIRST_DAY_DISCLOSURE,
  FIRST_DAY_DISCLOSURE_VERSION,
  activeCaptureLeases,
  appendLogLine,
  apply,
  pruneRetention,
} from './capture.js'

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const commands = []
  const sessionLog = {
    exclusions: [],
    registerExclusion(fn) {
      this.exclusions.push(fn)
      return () => {
        const index = this.exclusions.indexOf(fn)
        if (index >= 0) this.exclusions.splice(index, 1)
      }
    },
  }
  const ctx = {
    listeners,
    effects,
    commands: { register(definition) { commands.push(definition); return () => {} } },
    llm: { stream: async function* () {} },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
    },
    provide() {},
    get(name) {
      if (name === 'sessionLogDeepSeek') return sessionLog
      if (name === 'sessionTelemetry') return { sharing: 'full' }
      return undefined
    },
    agents: { get: () => undefined },
    sessionPersistence: {},
    logger: { warn() {} },
  }
  return { ctx, listeners, effects, commands }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

function seedSubject(dbPath) {
  const store = new LifeStore(dbPath)
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default') // seed -> active
  } finally {
    store.close()
  }
}

function readLogLines(logPath) {
  try {
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function dbRowsById(dbPath, table, orderBy = 'created_at') {
  const store = new LifeStore(dbPath)
  try {
    return store.db.prepare(`SELECT id FROM ${table} ORDER BY ${orderBy} ASC`).all().map((row) => row.id)
  } finally {
    store.close()
  }
}

function dbCount(dbPath, table) {
  const store = new LifeStore(dbPath)
  try {
    return store.count(table)
  } finally {
    store.close()
  }
}

function emit(listeners, sessionId, event) {
  for (const handler of listeners.get('session/event') ?? []) handler({ id: sessionId }, event)
}

function runTurn(listeners, sessionId, { turn = 1, seqBase = 1, text = `用户消息 ${sessionId} ${turn}` } = {}) {
  emit(listeners, sessionId, { type: 'turn/start', seq: seqBase, data: { turn } })
  emit(listeners, sessionId, { type: 'user/message', seq: seqBase + 1, data: { content: [{ type: 'text', text }] } })
  emit(listeners, sessionId, { type: 'assistant/message', seq: seqBase + 2, data: { turn, message: { content: [{ type: 'text', text: '好的。' }] } } })
  emit(listeners, sessionId, { type: 'turn/end', seq: seqBase + 3, data: { turn } })
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep(
    { agent: { session: { id: sessionId } }, turn },
    async () => ({ kind: 'enter', messages: [] }),
  )
}

test('disclosure provider-v4: names unknown provider retention/training terms and the legacy bootstrap gap', () => {
  assert.equal(FIRST_DAY_DISCLOSURE_VERSION, 'provider-v4')
  assert.ok(FIRST_DAY_DISCLOSURE.includes('unknown'), 'must disclose that provider retention/training terms are unknown')
  assert.ok(FIRST_DAY_DISCLOSURE.includes('bootstrap'), 'must mention the legacy bootstrap gap')
  for (const required of ['DeepSeek', 'qianwen', '6.3Astra', 'Gemini', '留存', '训练', 'not_controlled', 'no_record']) {
    assert.ok(FIRST_DAY_DISCLOSURE.includes(required), `disclosure must mention ${required}`)
  }
  assert.match(FIRST_DAY_DISCLOSURE, /bootstrap gap/)
  assert.match(FIRST_DAY_DISCLOSURE, /不伪造来源|不会为这些旧记录伪造来源/)
})

test('log rotation: events.ndjson rotates to .1/.2/.3 at the size threshold with 0600/0700 permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-log-rotate-'))
  try {
    const logsDir = join(dir, 'logs')
    const logPath = join(logsDir, 'events.ndjson')
    for (let index = 0; index < 8; index += 1) {
      appendLogLine(logPath, { ts: index, kind: 'test/line', n: index, pad: 'x'.repeat(120) }, { maxBytes: 400, keep: 3 })
    }
    assert.equal(statSync(logPath).mode & 0o777, 0o600)
    assert.equal(statSync(logsDir).mode & 0o777, 0o700)
    assert.equal(existsSync(`${logPath}.1`), true)
    assert.equal(existsSync(`${logPath}.2`), true)
    assert.equal(existsSync(`${logPath}.4`), false, 'only 3 rotated generations are kept')
    assert.deepEqual(readdirSync(logsDir).filter((name) => name.endsWith('.tmp')).length, 0)

    const files = [logPath, `${logPath}.1`, `${logPath}.2`, `${logPath}.3`].filter(existsSync)
    const all = files.flatMap((file) => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)))
    // Every line is still preserved somewhere across the generations; the newest is in the live file.
    for (let index = 0; index < 8; index += 1) {
      assert.ok(all.some((entry) => entry.n === index), `line ${index} must be preserved`)
    }
    const current = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    assert.equal(current.at(-1).n, 7)
    const gen1 = readFileSync(`${logPath}.1`, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    const gen2 = readFileSync(`${logPath}.2`, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    assert.ok(gen1[0].n > gen2[0].n, 'generation .1 is newer than .2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneRetention: keeps newest N, deletes oldest, protects retry candidates + latest state versions, never episodes/diary', () => {
  const store = new LifeStore(':memory:')
  try {
    store.addSubject('s1', 'test')
    for (let index = 0; index < 8; index += 1) {
      store.addCandidate({
        id: `c${index}`, subjectId: 's1', kind: 'fact', content: `候选${index}`,
        confidence: 0.5, createdAt: 1000 + index,
      })
    }
    // c2 is referenced by a pending consolidation retry: it must survive even
    // though it is older than the retained window.
    store.db.prepare(`INSERT INTO consolidation_retries (id, subject_id, status, attempts, last_error, candidate_ids_json, created_at, updated_at)
      VALUES ('r1', 's1', 'pending', 1, 'x', ?, 1, 1)`).run(JSON.stringify(['c2']))
    for (let index = 0; index < 6; index += 1) {
      store.db.prepare(`INSERT INTO recall_traces (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at)
        VALUES (?, 's', 't', '[]', '[]', '[]', '[]', 'test', 1, 1, ?)`).run(`rt${index}`, 1000 + index)
    }
    store.appendEpisode({ id: 'e1', subjectId: 's1', content: '一段经历', createdAt: 1 })
    store.addDiary({ id: 'd1', subjectId: 's1', day: '2026-12-24', text: '我记下今天。', sourceRefs: ['e1'], createdAt: 1 })

    const result = pruneRetention(store, {
      limits: { encoding_candidates: 4, recall_traces: 3, state_versions: 1000 },
      maxDeletePerRun: 100,
    })
    assert.deepEqual(dbRows(store, 'encoding_candidates'), ['c2', 'c5', 'c6', 'c7'],
      'oldest unprotected candidates are deleted; the pending-retry row and newest rows stay')
    assert.deepEqual(dbRows(store, 'recall_traces'), ['rt3', 'rt4', 'rt5'])
    assert.equal(store.count('episodes'), 1)
    assert.equal(store.count('diary_entries'), 1)
    assert.equal(result.deleted.encoding_candidates, 4)
    assert.equal(result.deleted.recall_traces, 3)
    assert.equal(result.deleted.state_versions, 0)
    assert.equal(result.totalDeleted, 7)

    // state_versions: keep the newest N but protect the latest version of
    // every entity (the "latest pointer" always stays resolvable).
    const storeState = new LifeStore(':memory:')
    try {
      for (let index = 0; index < 7; index += 1) {
        storeState.db.prepare(`INSERT INTO state_versions (id, subject_id, entity_type, entity_id, version, diff_json, source_ref, created_at)
          VALUES (?, 's1', 'episode', 'ent1', ?, '{}', null, ?)`).run(`sv${index}`, index + 1, 1000 + index)
      }
      storeState.db.prepare(`INSERT INTO state_versions (id, subject_id, entity_type, entity_id, version, diff_json, source_ref, created_at)
        VALUES ('sv-other', 's1', 'episode', 'ent2', 1, '{}', null, 500)`).run()
      const stateResult = pruneRetention(storeState, {
        limits: { encoding_candidates: 100, recall_traces: 100, state_versions: 4 },
        maxDeletePerRun: 100,
      })
      assert.deepEqual(dbRows(storeState, 'state_versions', 'created_at'),
        ['sv-other', 'sv4', 'sv5', 'sv6'],
        'oldest state versions are deleted; the latest version of each entity stays')
      assert.equal(stateResult.deleted.state_versions, 4)
    } finally {
      storeState.close()
    }

    // Bounded per pass: at most maxDeletePerRun rows per table, converging over passes.
    const store2 = new LifeStore(':memory:')
    try {
      store2.addSubject('s1', 'test')
      for (let index = 0; index < 5; index += 1) {
        store2.addCandidate({
          id: `k${index}`, subjectId: 's1', kind: 'fact', content: `k${index}`,
          confidence: 0.5, createdAt: 1000 + index,
        })
      }
      const first = pruneRetention(store2, {
        limits: { encoding_candidates: 2, recall_traces: 10, state_versions: 10 }, maxDeletePerRun: 1,
      })
      assert.equal(first.deleted.encoding_candidates, 1)
      assert.equal(store2.count('encoding_candidates'), 4)
      pruneRetention(store2, { limits: { encoding_candidates: 2, recall_traces: 10, state_versions: 10 }, maxDeletePerRun: 10 })
      assert.deepEqual(dbRows(store2, 'encoding_candidates'), ['k3', 'k4'])
    } finally {
      store2.close()
    }
  } finally {
    store.close()
  }
})

function dbRows(store, table, orderBy = 'created_at') {
  return store.db.prepare(`SELECT id FROM ${table} ORDER BY ${orderBy} ASC`).all().map((row) => row.id)
}

test('capture startup retention: prunes over-limit rows under the writer lease and logs capture/retention-prune', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-retention-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seed = new LifeStore(dbPath)
    try {
      seed.addSubject('default', 'test')
      seed.ensureLifecycle('default')
      for (let index = 0; index < 8; index += 1) {
        seed.addCandidate({
          id: `old-${index}`, subjectId: 'default', kind: 'fact', content: `旧候选${index}`,
          confidence: 0.5, createdAt: 1000 + index,
        })
      }
    } finally {
      seed.close()
    }
    const host = fakeHostCtx()
    try {
      apply(host.ctx, {
        root: dir, subjectId: 'default', logPath,
        retention: { encoding_candidates: 4, recall_traces: 100, state_versions: 100 },
      })
      const pruned = await waitFor(() => dbCount(dbPath, 'encoding_candidates') === 4)
      assert.equal(pruned, true, 'startup maintenance must prune candidates down to the configured limit')
      assert.deepEqual(dbRowsById(dbPath, 'encoding_candidates'), ['old-4', 'old-5', 'old-6', 'old-7'])
      const logs = readLogLines(logPath)
      const pruneLog = logs.find((entry) => entry.kind === 'capture/retention-prune')
      assert.ok(pruneLog, 'pruning must be logged')
      assert.equal(pruneLog.reason, 'startup')
      assert.equal(pruneLog.deleted.encoding_candidates, 4)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('capture budget gate: maxCalls 0 skips encode model calls, logs capture/budget-skip, writes no candidates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-budget-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    let streamCalls = 0
    const host = fakeHostCtx()
    host.ctx.llm.stream = async function* () {
      streamCalls += 1
      yield { type: 'text-delta', text: '[]' }
    }
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath, modelBudget: { maxCalls: 0 } })
      await runPreStep(host.listeners, 'sess-B', 1)
      runTurn(host.listeners, 'sess-B', { turn: 1, seqBase: 10, text: '用户：预算为零时不要调模型。' })
      const skipped = await waitFor(() => readLogLines(logPath).some((entry) => entry.kind === 'capture/encode-budget-skip'))
      assert.equal(skipped, true, 'the encode loop must record the budget skip')
      await sleep(150)
      assert.equal(streamCalls, 0, 'no model stream call may happen once maxCalls is 0')
      assert.equal(dbCount(dbPath, 'encoding_candidates'), 0)
      const logs = readLogLines(logPath)
      const skip = logs.find((entry) => entry.kind === 'capture/budget-skip')
      assert.ok(skip, 'ModelBudget must log capture/budget-skip')
      assert.equal(skip.phase, 'encode')
      assert.equal(skip.window, '24h')
      assert.equal(skip.limit.calls, 0)
      assert.equal(skip.used.calls, 0)
      const encodeSkip = logs.find((entry) => entry.kind === 'capture/encode-budget-skip')
      assert.equal(encodeSkip.phase, 'encode')
      assert.equal(encodeSkip.limit.calls, 0)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('capture diary backfill cap: a 0/day cap skips the diary and logs capture/diary-backfill-cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-backfill-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const base = Date.now() - 45 * 60 * 1000
    const seed = new LifeStore(dbPath)
    try {
      seed.addSubject('default', 'test')
      seed.ensureLifecycle('default')
      seed.appendEpisode({
        id: 'old-window-1', subjectId: 'default', sessionId: 'sess-old', role: 'user',
        kind: 'turn_user', content: '用户：旧窗口第一句。', createdAt: base,
      })
      seed.appendEpisode({
        id: 'old-window-2', subjectId: 'default', sessionId: 'sess-old', role: 'user',
        kind: 'turn_user', content: '用户：旧窗口第二句。', createdAt: base + 30_000,
      })
    } finally {
      seed.close()
    }
    const host = fakeHostCtx()
    try {
      apply(host.ctx, {
        root: dir, subjectId: 'default', logPath,
        diaryBackfillMaxPerDay: 0, diaryBackfillMinIntervalMs: 0,
      })
      await runPreStep(host.listeners, 'sess-N', 1)
      runTurn(host.listeners, 'sess-N', { turn: 1, seqBase: 10, text: '用户：触发一次编码和日记策略。' })
      const capped = await waitFor(() => readLogLines(logPath).some((entry) => entry.kind === 'capture/diary-backfill-cap'))
      assert.equal(capped, true, 'the capped diary window must be logged')
      await sleep(150)
      assert.equal(dbCount(dbPath, 'diary_entries'), 0, 'no diary may be written when the daily cap is 0')
      const cap = readLogLines(logPath).find((entry) => entry.kind === 'capture/diary-backfill-cap')
      assert.equal(cap.used, 0)
      assert.equal(cap.limit, 0)
      assert.equal(cap.reason, 'daily_cap')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('capture lease alert: sustained writer-lease-unavailable becomes a capture/alert event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-lease-alert-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  let holderStore = null
  let holderLease = null
  try {
    seedSubject(dbPath)
    holderStore = new LifeStore(dbPath)
    holderLease = new WriterLease(holderStore, { holder: 'test-holder' })
    await holderLease.acquire({ ttlMs: 60_000 })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, {
        root: dir, subjectId: 'default', logPath,
        writerLeaseWaitMs: 0, writerLeasePreStepWaitMs: 0,
        leaseUnavailableAlertThreshold: 3, leaseUnavailableAlertWindowMs: 60_000,
      })
      // A fresh session (no versioned disclosure yet) attempts several leased
      // writes in pre-step; every acquire fails fast against the held lease.
      await runPreStep(host.listeners, 'sess-L1', 1)
      await waitFor(() => readLogLines(logPath).some((entry) => entry.kind === 'capture/alert'))
      const logs = readLogLines(logPath)
      const unavailable = logs.filter((entry) => entry.kind === 'capture/writer-lease-unavailable')
      assert.ok(unavailable.length >= 3, `expected >= 3 lease-unavailable events, got ${unavailable.length}`)
      const alert = logs.find((entry) => entry.kind === 'capture/alert')
      assert.ok(alert, 'sustained lease-unavailable must emit capture/alert')
      assert.equal(alert.code, 'WRITER_LEASE_UNAVAILABLE_SUSTAINED')
      assert.ok(alert.count >= 3)
      assert.equal(alert.window, 60_000)
      assert.equal(alert.threshold, 3)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    try { holderLease?.close() } catch {}
    try { holderStore?.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('capture signal wiring: injected SIGTERM target releases active capture leases without force-exit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-capture-sigterm-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  const target = new EventEmitter()
  target.pid = 9999
  target.killed = []
  target.kill = (pid, signal) => { target.killed.push({ pid, signal }); return true }
  let released = 0
  const fakeLease = { release() { released += 1 } }
  activeCaptureLeases.add(fakeLease)
  try {
    seedSubject(dbPath)
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath, signalTarget: target })
      assert.equal(target.listenerCount('SIGTERM'), 1)
      target.emit('SIGTERM')
      assert.equal(released, 1, 'the active capture lease must be released on SIGTERM')
      assert.ok(released >= 1)
      await disposeAll(host.effects)
      assert.equal(target.listenerCount('SIGTERM'), 0, 'disposing capture removes its signal listener')
    } finally {
      activeCaptureLeases.delete(fakeLease)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
