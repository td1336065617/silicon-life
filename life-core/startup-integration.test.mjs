/**
 * task-58: startup-guard integration for capture (dsh-life-bundle/capture.js)
 * and the maintenance UI (life-core/ui.mjs).
 *
 * Every test works in a fresh temp directory; the real ~/.dsh/life database is
 * never touched. The guard's state path / alert log are derived from the temp
 * db path (LIFE_GUARD_* env vars are cleared for this process), and the
 * read-only cases rely on a chmod'ed file only.
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { apply as captureApply } from '../dsh-life-bundle/capture.js'

const UI_CLI = fileURLToPath(new URL('./ui.mjs', import.meta.url))
const UI_TOKEN = 'startup-integration-test-token-2026'

const SAVED_ENV = {
  state: process.env.LIFE_GUARD_STATE,
  alerts: process.env.LIFE_GUARD_ALERTS,
}
delete process.env.LIFE_GUARD_STATE
delete process.env.LIFE_GUARD_ALERTS
after(() => {
  if (SAVED_ENV.state === undefined) delete process.env.LIFE_GUARD_STATE
  else process.env.LIFE_GUARD_STATE = SAVED_ENV.state
  if (SAVED_ENV.alerts === undefined) delete process.env.LIFE_GUARD_ALERTS
  else process.env.LIFE_GUARD_ALERTS = SAVED_ENV.alerts
})

function tempRoot(t, label = 'startup-integration') {
  const dir = mkdtempSync(join(tmpdir(), `life-${label}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedDb(dbPath) {
  const store = new LifeStore(dbPath)
  try {
    store.addSubject('default', 'test')
  } finally {
    store.close()
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readLog(logPath) {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
  const commands = []
  const sessionLog = { exclusions: [], registerExclusion() { return () => {} } }
  const ctx = {
    listeners,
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

/** Make the db file read-only so the guard returns status=degraded, readOnly=true. */
function makeReadOnly(t, dbPath) {
  for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })
  chmodSync(dbPath, 0o444)
  t.after(() => {
    try { chmodSync(dbPath, 0o644) } catch {}
  })
}

/* -------------------------------------------------------------------------- */
/* capture                                                                     */
/* -------------------------------------------------------------------------- */

test('capture: blocked guard verdict refuses to start, before LifeStore opens', async (t) => {
  const root = tempRoot(t, 'capture-blocked')
  const dbPath = join(root, 'life.db')
  mkdirSync(dbPath) // a directory at the db path -> guard blocks with db_not_a_file
  const logPath = join(root, 'events.ndjson')
  const { ctx, effects } = fakeHostCtx()
  try {
    assert.throws(
      () => captureApply(ctx, { root, subjectId: 'default', logPath }),
      /life capture refuses to start: startup guard is blocked/,
    )
    assert.equal(effects.length, 0, 'capture must not wire anything before the guard allows startup')

    const state = readJson(join(root, 'guard', 'dsh-web-life.state.json'))
    assert.equal(state.unit, 'dsh-web-life')
    assert.equal(state.status, 'blocked')
    assert.equal(state.canStart, false)
    assert.equal(state.readOnly, true)

    const guardLog = readLog(logPath).find((entry) => entry.kind === 'capture/startup-guard')
    assert.ok(guardLog, 'the guard decision must be logged')
    assert.equal(guardLog.status, 'blocked')
    assert.equal(guardLog.readOnly, true)
    assert.equal(guardLog.canStart, false)
    assert.ok(guardLog.alerts.some((alert) => alert.code === 'db_not_a_file'))

    // Nothing was opened: the path is still the directory we created.
    assert.equal(statSync(dbPath).isDirectory(), true)
  } finally {
    await disposeAll(effects)
  }
})

test('capture: readOnly degrade fails closed because LifeStore has no read-only mode', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root ignores file permission bits')
    return
  }
  const root = tempRoot(t, 'capture-readonly')
  const dbPath = join(root, 'life.db')
  seedDb(dbPath)
  makeReadOnly(t, dbPath)
  const logPath = join(root, 'events.ndjson')
  const { ctx, effects } = fakeHostCtx()
  try {
    assert.throws(
      () => captureApply(ctx, { root, subjectId: 'default', logPath }),
      /requires read-only mode/,
    )
    assert.equal(effects.length, 0)

    const state = readJson(join(root, 'guard', 'dsh-web-life.state.json'))
    assert.equal(state.status, 'degraded')
    assert.equal(state.readOnly, true)
    assert.equal(state.canStart, true)

    const guardLog = readLog(logPath).find((entry) => entry.kind === 'capture/startup-guard')
    assert.equal(guardLog.status, 'degraded')
    assert.equal(guardLog.readOnly, true)
    assert.ok(guardLog.alerts.some((alert) => alert.code === 'db_not_writable'))
  } finally {
    await disposeAll(effects)
  }
})

test('capture: warning-only degraded (missing db) is allowed and logged, then LifeStore initializes', async (t) => {
  const root = tempRoot(t, 'capture-missing')
  const dbPath = join(root, 'life.db')
  const logPath = join(root, 'events.ndjson')
  const { ctx, effects } = fakeHostCtx()
  try {
    assert.doesNotThrow(() => captureApply(ctx, {
      root, subjectId: 'default', logPath, backupPolicyIntervalMs: 60_000,
    }))
    assert.equal(existsSync(dbPath), true, 'LifeStore must still initialize a fresh database')

    const guardLog = readLog(logPath).find((entry) => entry.kind === 'capture/startup-guard')
    assert.ok(guardLog)
    assert.equal(guardLog.status, 'degraded')
    assert.equal(guardLog.readOnly, false)
    assert.equal(guardLog.canStart, true)
    assert.ok(guardLog.alerts.some((alert) => alert.code === 'db_missing'))

    const state = readJson(join(root, 'guard', 'dsh-web-life.state.json'))
    assert.equal(state.status, 'degraded')
    assert.equal(state.readOnly, false)
  } finally {
    await disposeAll(effects)
  }
})

test('capture: healthy database logs status=ok and starts', async (t) => {
  const root = tempRoot(t, 'capture-ok')
  const dbPath = join(root, 'life.db')
  seedDb(dbPath)
  const logPath = join(root, 'events.ndjson')
  const { ctx, effects } = fakeHostCtx()
  try {
    assert.doesNotThrow(() => captureApply(ctx, { root, subjectId: 'default', logPath }))
    const guardLog = readLog(logPath).find((entry) => entry.kind === 'capture/startup-guard')
    assert.equal(guardLog.status, 'ok')
    assert.equal(guardLog.readOnly, false)
    assert.equal(guardLog.canStart, true)
    assert.deepEqual(guardLog.alerts, [])
  } finally {
    await disposeAll(effects)
  }
})

/* -------------------------------------------------------------------------- */
/* ui.mjs                                                                      */
/* -------------------------------------------------------------------------- */

test('ui: blocked guard verdict refuses to create the server', (t) => {
  const root = tempRoot(t, 'ui-blocked')
  const dbPath = join(root, 'life.db')
  mkdirSync(dbPath)
  assert.throws(
    () => createLifeUiServer({ dbPath, backupDir: join(root, 'backups'), token: UI_TOKEN }),
    /life-ui refuses to start: startup guard is blocked/,
  )
  const state = readJson(join(root, 'guard', 'life-ui.state.json'))
  assert.equal(state.unit, 'life-ui')
  assert.equal(state.status, 'blocked')
  assert.equal(state.canStart, false)
  assert.equal(state.readOnly, true)
})

test('ui: CLI logs status/readOnly and exits non-zero when the guard blocks', (t) => {
  const root = tempRoot(t, 'ui-cli-blocked')
  const dbPath = join(root, 'life.db')
  mkdirSync(dbPath)
  const res = spawnSync(process.execPath, [UI_CLI, '--db', dbPath, '--port', '0', '--token', UI_TOKEN], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(res.status, 1)
  assert.match(res.stderr, /life-ui startup guard degraded: status=blocked readOnly=true canStart=false/)
  assert.match(res.stderr, /life-ui startup refused: life-ui refuses to start: startup guard is blocked/)
})

test('ui: readOnly degrade refuses to open LifeStore', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root ignores file permission bits')
    return
  }
  const root = tempRoot(t, 'ui-readonly')
  const dbPath = join(root, 'life.db')
  seedDb(dbPath)
  makeReadOnly(t, dbPath)
  assert.throws(
    () => createLifeUiServer({ dbPath, backupDir: join(root, 'backups'), token: UI_TOKEN }),
    /requires read-only mode/,
  )
  const state = readJson(join(root, 'guard', 'life-ui.state.json'))
  assert.equal(state.status, 'degraded')
  assert.equal(state.readOnly, true)
  assert.equal(state.canStart, true)
})

test('ui: warning-only degraded (missing db) still starts and initializes the database', async (t) => {
  const root = tempRoot(t, 'ui-missing')
  const dbPath = join(root, 'life.db')
  const server = createLifeUiServer({ dbPath, backupDir: join(root, 'backups'), token: UI_TOKEN })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  try {
    assert.equal(existsSync(dbPath), true)
    const state = readJson(join(root, 'guard', 'life-ui.state.json'))
    assert.equal(state.unit, 'life-ui')
    assert.equal(state.status, 'degraded')
    assert.equal(state.readOnly, false)
    assert.equal(state.canStart, true)
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
})

/* -------------------------------------------------------------------------- */
/* P4 re-audit: test isolation for the unit's guard env                        */
/* -------------------------------------------------------------------------- */

test('capture: unit guard env is ignored when LIFE_DB names another database', async (t) => {
  const root = tempRoot(t, 'capture-env-isolation')
  const decoyDir = tempRoot(t, 'capture-env-decoy')
  const envState = join(decoyDir, 'guard', 'dsh-web-life.state.json')
  const envAlerts = join(decoyDir, 'guard', 'startup-alerts.jsonl')
  const saved = {
    db: process.env.LIFE_DB,
    state: process.env.LIFE_GUARD_STATE,
    alerts: process.env.LIFE_GUARD_ALERTS,
  }
  process.env.LIFE_DB = join(decoyDir, 'life.db')
  process.env.LIFE_GUARD_STATE = envState
  process.env.LIFE_GUARD_ALERTS = envAlerts
  t.after(() => {
    for (const [key, value] of [['LIFE_DB', saved.db], ['LIFE_GUARD_STATE', saved.state], ['LIFE_GUARD_ALERTS', saved.alerts]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const logPath = join(root, 'events.ndjson')
  const { ctx, effects } = fakeHostCtx()
  try {
    await captureApply(ctx, { root, subjectId: 'default', logPath })
    assert.equal(existsSync(envState), false, 'must not write the unit guard state for a different db')
    assert.equal(existsSync(envAlerts), false, 'must not write the unit alert log for a different db')
    const state = readJson(join(root, 'guard', 'dsh-web-life.state.json'))
    assert.equal(state.unit, 'dsh-web-life')
    assert.equal(state.dbPath, join(root, 'life.db'))
    assert.equal(state.canStart, true)
  } finally {
    await disposeAll(effects)
  }
})
