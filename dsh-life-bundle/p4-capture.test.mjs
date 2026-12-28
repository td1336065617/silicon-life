/**
 * P4 close (Gemini ethics/experience re-review, 2026-12-24) — capture layer:
 *  - A: no_record (/life-norecord, /life-exit) persists in `<root>/no-record.json`
 *    (0600, atomic), survives a process restart, and corrupt state is
 *    fail-closed (every session is no_record; /life-record refuses).
 *  - B: a non-active lifecycle freezes pre-step injection and post-turn capture
 *    (`capture/lifecycle-frozen-skip`), and returning to active resumes.
 *  - E: `<life-prospective>` carries no internal item id / exact ISO timestamp,
 *    and recall envelopes inherit sensitivity/trust from source_envelopes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { createInitiative, decideInitiative } from '../life-core/initiative.mjs'
import {
  NO_RECORD_STATE_FILE,
  apply,
  buildProspectiveReminder,
  loadNoRecordState,
  recallEnvelopeAttrs,
  relativeDueLabel,
  saveNoRecordState,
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

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return false
}

function seedSubject(dbPath, { paused = false } = {}) {
  const store = new LifeStore(dbPath)
  try {
    store.addSubject('default', 'test')
    store.ensureLifecycle('default') // seed -> active
    if (paused) store.transitionLifecycle('default', 'paused', { by: 'owner', reason: 'test' })
    return store
  } finally {
    store.close()
  }
}

function readEpisodes(dbPath, sessionId) {
  const store = new LifeStore(dbPath)
  try {
    return store.listEpisodes('default').filter((episode) => episode.session_id === sessionId)
  } finally {
    store.close()
  }
}

function readAudits(dbPath) {
  const store = new LifeStore(dbPath)
  try {
    return store.exportAudit('default', 100000)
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

function messageTexts(decision) {
  return (decision?.messages ?? []).map((message) => (message?.content ?? [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join(''))
}

function readLogLines(logPath) {
  try {
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

test('no_record state file: missing/valid/corrupt semantics and 0600 atomic save', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-norecord-state-'))
  try {
    const file = join(dir, NO_RECORD_STATE_FILE)
    const missing = loadNoRecordState(dir)
    assert.equal(missing.corrupt, false)
    assert.deepEqual(missing.sessionIds, [])

    saveNoRecordState(dir, ['sess-B', 'sess-A', 'sess-A'])
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(loadNoRecordState(dir).sessionIds, ['sess-A', 'sess-B'])
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0, 'no temp file left behind')

    writeFileSync(file, '{ not json', { mode: 0o600 })
    const corrupt = loadNoRecordState(dir)
    assert.equal(corrupt.corrupt, true)
    assert.deepEqual(corrupt.sessionIds, [])
    assert.ok(corrupt.error)

    writeFileSync(file, JSON.stringify({ version: 99, sessionIds: ['x'] }), { mode: 0o600 })
    assert.equal(loadNoRecordState(dir).corrupt, true)
    writeFileSync(file, JSON.stringify({ version: 1, sessionIds: ['ok', 42] }), { mode: 0o600 })
    assert.equal(loadNoRecordState(dir).corrupt, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('A: no_record persists in no-record.json (0600) and survives a capture restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-norecord-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  const statePath = join(dir, NO_RECORD_STATE_FILE)
  try {
    seedSubject(dbPath)
    const one = fakeHostCtx()
    try {
      apply(one.ctx, { root: dir, subjectId: 'default', logPath })
      const norecord = one.commands.find((command) => command.name === 'life-norecord')
      assert.equal(typeof norecord?.handler, 'function')
      const result = norecord.handler({ agent: { session: { id: 'sess-A' } }, rawInput: '' })
      assert.equal(result.kind, 'success')
      assert.equal(existsSync(statePath), true)
      assert.equal(statSync(statePath).mode & 0o777, 0o600)
      assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).sessionIds, ['sess-A'])

      // Same process: the session is already silent.
      runTurn(one.listeners, 'sess-A', { turn: 1 })
      await sleep(250)
      assert.equal(readEpisodes(dbPath, 'sess-A').length, 0)
    } finally {
      await disposeAll(one.effects)
    }

    // A brand-new capture instance is the equivalent of a process restart.
    const two = fakeHostCtx()
    try {
      apply(two.ctx, { root: dir, subjectId: 'default', logPath })
      await runPreStep(two.listeners, 'sess-A', 1)
      runTurn(two.listeners, 'sess-A', { turn: 1, seqBase: 100 })
      await runPreStep(two.listeners, 'sess-B', 1)
      runTurn(two.listeners, 'sess-B', { turn: 1, seqBase: 200 })
      assert.equal(await waitFor(() => readEpisodes(dbPath, 'sess-B').length > 0), true,
        'normal session B must capture after restart')
      await sleep(250)
      assert.equal(readEpisodes(dbPath, 'sess-A').length, 0,
        'no_record session A must stay silent after restart')

      // /life-record removes the persisted entry.
      const record = two.commands.find((command) => command.name === 'life-record')
      const cleared = record.handler({ agent: { session: { id: 'sess-A' } }, rawInput: '' })
      assert.equal(cleared.kind, 'success')
      assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).sessionIds, [])
    } finally {
      await disposeAll(two.effects)
    }

    const logs = readLogLines(logPath)
    assert.ok(logs.some((entry) => entry.kind === 'capture/norecord-on' && entry.persisted === true))
    assert.ok(logs.some((entry) => entry.kind === 'capture/norecord-off' && entry.persisted === true))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('A: /life-exit confirm persists no_record across restart and leaves the lifecycle active', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-life-exit-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  const statePath = join(dir, NO_RECORD_STATE_FILE)
  try {
    seedSubject(dbPath)
    const one = fakeHostCtx()
    try {
      apply(one.ctx, { root: dir, subjectId: 'default', logPath })
      const exit = one.commands.find((command) => command.name === 'life-exit')
      const first = exit.handler({ agent: { session: { id: 'sess-E' } }, rawInput: '' })
      assert.equal(first.kind, 'success')
      const second = exit.handler({ agent: { session: { id: 'sess-E' } }, rawInput: 'confirm' })
      assert.equal(second.kind, 'success')
      assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).sessionIds, ['sess-E'])
    } finally {
      await disposeAll(one.effects)
    }
    // /life-exit is a session-scoped no_record preference, not a lifecycle change.
    const store = new LifeStore(dbPath)
    try {
      assert.equal(store.getLifecycle('default')?.state, 'active')
    } finally {
      store.close()
    }

    const two = fakeHostCtx()
    try {
      apply(two.ctx, { root: dir, subjectId: 'default', logPath })
      await runPreStep(two.listeners, 'sess-E', 1)
      runTurn(two.listeners, 'sess-E', { turn: 1, seqBase: 300 })
      await sleep(300)
      assert.equal(readEpisodes(dbPath, 'sess-E').length, 0,
        '/life-exit no_record must survive the restart')
    } finally {
      await disposeAll(two.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('A: corrupt no-record.json fails closed (all sessions no_record, /life-record refuses)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-norecord-corrupt-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  const statePath = join(dir, NO_RECORD_STATE_FILE)
  try {
    seedSubject(dbPath)
    writeFileSync(statePath, '{ this is not json', { mode: 0o600 })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath }) // must not throw
      await runPreStep(host.listeners, 'sess-A', 1)
      await runPreStep(host.listeners, 'sess-B', 1)
      runTurn(host.listeners, 'sess-A', { turn: 1, seqBase: 10 })
      runTurn(host.listeners, 'sess-B', { turn: 1, seqBase: 20 })
      await sleep(300)
      assert.equal(readEpisodes(dbPath, 'sess-A').length, 0)
      assert.equal(readEpisodes(dbPath, 'sess-B').length, 0)

      const record = host.commands.find((command) => command.name === 'life-record')
      const refused = record.handler({ agent: { session: { id: 'sess-A' } }, rawInput: '' })
      assert.equal(refused.kind, 'error')
      assert.match(refused.text, /损坏/)

      runTurn(host.listeners, 'sess-A', { turn: 2, seqBase: 30 })
      await sleep(250)
      assert.equal(readEpisodes(dbPath, 'sess-A').length, 0,
        'a refused /life-record must not lift the fail-closed state')
      assert.equal(readFileSync(statePath, 'utf8'), '{ this is not json',
        'fail-closed mode must not overwrite or silently repair the corrupt state file')
    } finally {
      await disposeAll(host.effects)
    }
    const logs = readLogLines(logPath)
    const corrupt = logs.find((entry) => entry.kind === 'capture/norecord-state-corrupt')
    assert.ok(corrupt, 'the corrupt state file must be logged')
    assert.equal(corrupt.failClosed, true)
    assert.ok(logs.some((entry) => entry.kind === 'capture/norecord-fail-closed'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B: paused lifecycle freezes pre-step injection and turn capture; active resumes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-freeze-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seed = seedSubject(dbPath, { paused: true })
    const seed2 = new LifeStore(dbPath)
    try {
      seed2.addSelfState({ id: 'self:default:1', subjectId: 'default', version: 1, text: '我记着一些事。', diff: {}, createdAt: Date.now() })
      seed2.addProspective({
        id: 'prospective:internal-123', subjectId: 'default', content: '去看看牙医',
        trigger: { type: 'time', args: {} }, dueAt: Date.now() - 60_000,
      })
    } finally {
      seed2.close()
    }
    void seed

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })

      const frozen = await runPreStep(host.listeners, 'sess-P', 1)
      assert.equal((frozen.messages ?? []).length, 0, 'paused pre-step must inject nothing')
      runTurn(host.listeners, 'sess-P', { turn: 1, seqBase: 10 })
      await sleep(300)
      assert.equal(readEpisodes(dbPath, 'sess-P').length, 0, 'paused turn must not be captured')
      assert.equal(readAudits(dbPath).some((row) => row.event.startsWith('first_day_disclosure')), false,
        'no pre-step audit write while paused')

      let logs = readLogLines(logPath)
      assert.ok(logs.some((entry) => entry.kind === 'capture/lifecycle-frozen-skip' && entry.phase === 'pre-step'))
      assert.ok(logs.some((entry) => entry.kind === 'capture/lifecycle-frozen-skip' && entry.phase === 'turn-capture'))

      // Resume to active (operator transition simulated directly in SQL, as
      // allowed for tests: active-return is a high-risk transition needing C-08).
      const admin = new LifeStore(dbPath)
      try {
        admin.db.prepare("UPDATE lifecycle_states SET state = 'active', last_transition_at = ? WHERE subject_id = ?")
          .run(Date.now(), 'default')
      } finally {
        admin.close()
      }

      const resumed = await runPreStep(host.listeners, 'sess-P', 2)
      const texts = messageTexts(resumed).join('\n')
      assert.ok(texts.includes('<life-first-day>'), 'active pre-step injects the disclosure again')
      assert.ok(texts.includes('<life-self-state>'), 'active pre-step injects the self-state')
      assert.ok(texts.includes('<life-prospective>'), 'active pre-step injects due prospective items')
      const prospectiveBlock = messageTexts(resumed)
        .find((text) => text.includes('<life-prospective>')) ?? ''
      assert.ok(prospectiveBlock.includes('去看看牙医'))
      assert.equal(prospectiveBlock.includes('prospective:internal-123'), false,
        'injected prospective text must not leak the internal item id')
      assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(prospectiveBlock), false,
        'injected prospective text must not leak an exact ISO timestamp')
      assert.match(prospectiveBlock, /到期|天内|天后/)

      runTurn(host.listeners, 'sess-P', { turn: 3, seqBase: 40 })
      assert.equal(await waitFor(() => readEpisodes(dbPath, 'sess-P').length > 0), true,
        'turn capture resumes once the lifecycle is active again')
      logs = readLogLines(logPath)
      assert.equal(logs.filter((entry) => entry.kind === 'capture/lifecycle-frozen-skip').length >= 2, true)
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D2: pre-step injects <life-identity> from the identity contract; the block is never captured back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-identity-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const seed = new LifeStore(dbPath)
    try {
      seed.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
      seed.ensureIdentityContract('default')
      seed.createIdentityContract({
        subjectId: 'default',
        constitutionCore: ['诚实', '不伤害'], mustKeep: ['不自称人类'], mayChange: ['diary'],
        voiceAndName: { name: '小满', selfName: '我', tone: '克制' },
        approvedBy: 'owner', auditRef: 'test:identity',
      })
    } finally { seed.close() }

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const decision = await runPreStep(host.listeners, 'sess-I', 1)
      const block = messageTexts(decision).find((text) => text.includes('<life-identity>')) ?? ''
      assert.ok(block.includes('名字：小满'), 'identity name is injected')
      assert.ok(block.includes('必须保留：不自称人类'), 'must-keep is injected')
      assert.ok(block.includes('核心价值：诚实、不伤害'), 'core values are injected')
      assert.ok(block.length < 400, 'the identity block stays bounded')

      emit(host.listeners, 'sess-I', { type: 'turn/start', seq: 1, data: { turn: 2 } })
      emit(host.listeners, 'sess-I', { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '<life-identity>\n名字：小满\n</life-identity>' }] } })
      emit(host.listeners, 'sess-I', { type: 'assistant/message', seq: 3, data: { turn: 2, message: { content: [{ type: 'text', text: '收到。' }] } } })
      emit(host.listeners, 'sess-I', { type: 'turn/end', seq: 4, data: { turn: 2 } })
      await sleep(200)
      const eps = readEpisodes(dbPath, 'sess-I')
      assert.equal(eps.some((e) => String(e.content).includes('<life-identity>')), false,
        'the injected identity block must not be captured as memory')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D3: an approved <life-initiative> is injected once and marked used; unapproved ones are not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-initiative-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const seed = new LifeStore(dbPath)
    let yesId = null
    try {
      const yes = createInitiative(seed.db, { subjectId: 'default', content: '想问你今天过得怎么样', now: 1000 })
      yesId = yes.id
      decideInitiative(seed.db, { id: yes.id, subjectId: 'default', decision: 'approve', now: 2000 })
      createInitiative(seed.db, { subjectId: 'default', content: '这条还没批', now: 3000 })
    } finally { seed.close() }
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-N', 1)
      const block = messageTexts(first).find((text) => text.includes('<life-initiative>')) ?? ''
      assert.ok(block.includes('想问你今天过得怎么样'), 'approved initiative is injected')
      assert.equal(block.includes('这条还没批'), false, 'unapproved initiative is not injected')
      const check = new LifeStore(dbPath)
      try {
        assert.equal(check.db.prepare('SELECT status FROM initiatives WHERE id = ?').get(yesId).status, 'used')
      } finally { check.close() }
      const second = await runPreStep(host.listeners, 'sess-N', 2)
      assert.equal(messageTexts(second).some((text) => text.includes('<life-initiative>')), false,
        'a used initiative is never injected twice')
      const logs = readLogLines(logPath)
      assert.ok(logs.some((entry) => entry.kind === 'capture/initiative' && entry.id === yesId))
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D4: a live affect marker injects one <life-tone> line (and only then)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-tone-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const seed = new LifeStore(dbPath)
    try {
      seed.addAffectMarker({
        id: 'aff-tone', subjectId: 'default', kind: 'worry', intensity: 0.9,
        causeSummary: 'x', evidenceRefs: [], createdAt: Date.now(), expiresAt: Date.now() + 3600_000,
      })
    } finally { seed.close() }
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-T', 1)
      const block = messageTexts(first).find((text) => text.includes('<life-tone>')) ?? ''
      assert.ok(block.includes('此刻我有点担心——先问清楚，再给结论。'), 'tone hint follows the live affect kind')
      const logs = readLogLines(logPath)
      assert.ok(logs.some((entry) => entry.kind === 'capture/tone' && entry.affectKind === 'worry'))
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D4b: without any live affect marker there is no <life-tone> block and no capture/tone log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-tone-neg-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-T0', 1)
      assert.equal(messageTexts(first).some((text) => text.includes('<life-tone>')), false, 'no live affect → no tone block')
      assert.equal(readLogLines(logPath).some((entry) => entry.kind === 'capture/tone'), false, 'and no tone log')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D5: <life-relations> injects the person + summary line (and disappears without relationships)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-relations-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const seed = new LifeStore(dbPath)
    try {
      seed.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
        VALUES ('rel-1', 'default', '小明', '小明：近来更像是在往近处走（依据 2 条）', '[]', 2000, 2, 0, NULL, 2)`).run()
    } finally { seed.close() }
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-R', 1)
      const block = messageTexts(first).find((text) => text.includes('<life-relations>')) ?? ''
      assert.ok(block.includes('小明：近来更像是在往近处走（依据 2 条）'))
      assert.equal(block.includes('rel-1'), false, 'no raw relationship id in the block')
      assert.ok(readLogLines(logPath).some((entry) => entry.kind === 'capture/relations' && entry.count === 1))
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D5b: without relationships there is no <life-relations> block and no capture/relations log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-relations-neg-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-R0', 1)
      assert.equal(messageTexts(first).some((text) => text.includes('<life-relations>')), false, 'no relationships → no relations block')
      assert.equal(readLogLines(logPath).some((entry) => entry.kind === 'capture/relations'), false, 'and no relations log')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('F: the runPolicy startup tick runs the weekly reconcile report (real fakeHostCtx + apply)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-reconcile-tick-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      await sleep(6000)
      const logs = readLogLines(logPath)
      assert.ok(logs.some((entry) => entry.kind === 'capture/reconcile-report'), 'capture/reconcile-report logged by the startup policy tick')
      const store = new LifeStore(dbPath)
      try {
        const n = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'memory_reconcile_report'").get().n
        assert.ok(n >= 1, 'the report row landed in audit_log')
      } finally { store.close() }
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E: prospective reminder has no internal id or exact ISO timestamp', () => {
  const now = Date.UTC(2026, 11, 24, 12, 0, 0)
  assert.equal(relativeDueLabel(now - 1000, now), '（已到期）')
  assert.equal(relativeDueLabel(now + 2 * 3600 * 1000, now), '（24 小时内到期）')
  assert.equal(relativeDueLabel(now + 3 * 24 * 3600 * 1000, now), '（约 3 天后到期）')
  assert.equal(relativeDueLabel(null, now), '')

  const text = buildProspectiveReminder([
    { id: 'prospective:internal-123', content: '去看看牙医', due_at: now + 3 * 24 * 3600 * 1000 },
    { id: 'prospective:secret-456', content: '交周报', due_at: now - 5000 },
  ], now)
  assert.ok(text.includes('去看看牙医'))
  assert.ok(text.includes('交周报'))
  assert.equal(text.includes('prospective:'), false, 'must not leak internal item ids')
  assert.equal(text.includes('internal-123'), false)
  assert.equal(text.includes('secret-456'), false)
  assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text), false, 'must not leak exact ISO timestamps')
  assert.match(text, /约 3 天后到期/)
})

test('E: recall envelopes inherit sensitivity/trust from source_envelopes (no hardcoded normal/role trust)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p4-recall-envelope-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seed = new LifeStore(dbPath)
    try {
      seed.addSubject('default', 'test')
      seed.ensureLifecycle('default')
      const t = Date.now() - 5000
      const add = (id, sourceId, sensitivity, trust, content, sessionId) => {
        seed.addSource({ id: sourceId, sourceKind: 'user_direct', trust, sensitivity })
        seed.appendEpisode({
          id, subjectId: 'default', sessionId, role: 'user', kind: 'turn_user',
          content, sourceId, createdAt: t,
        })
      }
      // Older episodes that the FTS recall will find for each current message.
      add('old-local', 'src-local', 'local_only', 'trusted_user', '蓝色机密计划', 'sess-other')
      add('old-untrusted', 'src-untrusted', 'sensitive', 'untrusted', '紫色普通偏好', 'sess-other')
      add('old-trusted', 'src-trusted', 'sensitive', 'trusted_user', '绿色正常对话', 'sess-other')
      // Current user messages (one per session) drive the recall query.
      seed.appendEpisode({ id: 'cur-local', subjectId: 'default', sessionId: 'sess-L', role: 'user', kind: 'turn_user', content: '蓝色机密计划', createdAt: t + 1000 })
      seed.appendEpisode({ id: 'cur-untrusted', subjectId: 'default', sessionId: 'sess-U', role: 'user', kind: 'turn_user', content: '紫色普通偏好', createdAt: t + 1000 })
      seed.appendEpisode({ id: 'cur-trusted', subjectId: 'default', sessionId: 'sess-S', role: 'user', kind: 'turn_user', content: '绿色正常对话', createdAt: t + 1000 })

      // Unit-level contract.
      assert.deepEqual(
        { ...recallEnvelopeAttrs(seed, 'old-local', 'user'), inherited: true },
        { origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'local_only', inherited: true },
      )
      assert.equal(recallEnvelopeAttrs(seed, 'old-untrusted', 'user').trust_level, 'untrusted')
      const noEnvelope = seed.appendEpisode({
        id: 'no-envelope', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user',
        content: '没有信封的消息', sourceId: null, createdAt: t,
      })
      assert.equal(noEnvelope.inserted, true)
      const fallback = recallEnvelopeAttrs(seed, 'no-envelope', 'user')
      assert.equal(fallback.inherited, false)
      assert.equal(fallback.sensitivity, 'sensitive', 'a missing envelope must not degrade to normal')
    } finally {
      seed.close()
    }

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })

      const localDecision = await runPreStep(host.listeners, 'sess-L', 1)
      const localText = messageTexts(localDecision).join('\n')
      assert.equal(localText.includes('<life-recall>'), false,
        'a local_only source episode must be rejected by the inherited envelope, not injected')

      const untrustedDecision = await runPreStep(host.listeners, 'sess-U', 1)
      const untrustedText = messageTexts(untrustedDecision).join('\n')
      assert.equal(untrustedText.includes('<life-recall>'), false,
        'an untrusted source episode must not be injected as trusted_user')

      const trustedDecision = await runPreStep(host.listeners, 'sess-S', 1)
      const trustedText = messageTexts(trustedDecision).join('\n')
      assert.ok(trustedText.includes('<life-recall>'), 'a trusted/sensitive source episode is still recallable')
      assert.ok(trustedText.includes('绿色正常对话'))
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
