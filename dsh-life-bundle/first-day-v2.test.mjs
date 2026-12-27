import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import {
  FIRST_DAY_DISCLOSURE,
  FIRST_DAY_DISCLOSURE_AUDIT_KEY,
  FIRST_DAY_DISCLOSURE_VERSION,
  apply,
  hasFirstDayDisclosureVersion,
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

function seedSubject(dbPath, { legacy = false, versioned = false, filler = 0 } = {}) {
  const store = new LifeStore(dbPath)
  try {
    store.addSubject('default', 'test')
    if (legacy) store.markFirstDayDisclosure('default')
    if (versioned) {
      store.recordAudit('default', FIRST_DAY_DISCLOSURE_AUDIT_KEY, {
        at: 1,
        version: FIRST_DAY_DISCLOSURE_VERSION,
      })
    }
    // Filler rows push any earlier audit row beyond the default listAudit(100)
    // window, so the versioned check must query audit_log rather than scan the
    // latest rows.
    for (let i = 0; i < filler; i += 1) store.recordAudit('default', 'filler_event', { i })
    return store.exportAudit('default', 100000)
  } finally {
    store.close()
  }
}

function readAudit(dbPath) {
  const store = new LifeStore(dbPath)
  try {
    return store.exportAudit('default', 100000)
  } finally {
    store.close()
  }
}

async function runPreStep(listeners, sessionId, turn) {
  const preStep = listeners.get('agent/pre-step')?.[0]
  assert.equal(typeof preStep, 'function', 'capture.apply must register agent/pre-step')
  return preStep(
    { agent: { session: { id: sessionId } }, turn },
    async () => ({ kind: 'enter', messages: [] }),
  )
}

function firstDayMessages(decision) {
  return (decision?.messages ?? []).filter((message) => (message?.content ?? []).some(
    (block) => typeof block?.text === 'string' && block.text.includes('<life-first-day>'),
  ))
}

test('existing subject with only the legacy audit gets the current disclosure once, legacy row kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-first-day-v2-legacy-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seeded = seedSubject(dbPath, { legacy: true, filler: 120 })
    const legacyRow = seeded.find((row) => row.event === 'first_day_disclosure')
    assert.ok(legacyRow, 'fixture must contain the old first_day_disclosure audit row')
    assert.equal(seeded.some((row) => row.event === FIRST_DAY_DISCLOSURE_AUDIT_KEY), false)

    const { ctx, listeners, effects } = fakeHostCtx()
    try {
      apply(ctx, { root: dir, subjectId: 'default', logPath })

      const first = await runPreStep(listeners, 'sess-A', 1)
      const injected = firstDayMessages(first)
      assert.equal(injected.length, 1, 'existing subject must receive the new disclosure on its next pre-step')
      assert.ok(injected[0].content[0].text.includes(FIRST_DAY_DISCLOSURE),
        'the injected payload must be the current FIRST_DAY_DISCLOSURE')
      for (const required of ['DeepSeek', 'qianwen', 'not_controlled', 'no_record', 'unknown', 'bootstrap']) {
        assert.ok(injected[0].content[0].text.includes(required), `injected disclosure must mention ${required}`)
      }

      // A later turn and a different session of the same subject must not resend it.
      const second = await runPreStep(listeners, 'sess-A', 2)
      assert.equal(firstDayMessages(second).length, 0)
      const otherSession = await runPreStep(listeners, 'sess-B', 1)
      assert.equal(firstDayMessages(otherSession).length, 0)
    } finally {
      await disposeAll(effects)
    }

    // A fresh plugin instance (restart) must also stay quiet.
    const { ctx: ctx2, listeners: listeners2, effects: effects2 } = fakeHostCtx()
    try {
      apply(ctx2, { root: dir, subjectId: 'default', logPath })
      const afterRestart = await runPreStep(listeners2, 'sess-C', 1)
      assert.equal(firstDayMessages(afterRestart).length, 0)
    } finally {
      await disposeAll(effects2)
    }

    const audits = readAudit(dbPath)
    const legacyRows = audits.filter((row) => row.event === 'first_day_disclosure')
    assert.equal(legacyRows.length, 1, 'the old audit row must be kept, not replaced')
    assert.equal(legacyRows[0].id, legacyRow.id, 'the old audit row identity must be unchanged')
    assert.deepEqual(legacyRows[0].payload, legacyRow.payload)
    const versionRows = audits.filter((row) => row.event === FIRST_DAY_DISCLOSURE_AUDIT_KEY)
    assert.equal(versionRows.length, 1, 'exactly one versioned audit row is written')
    assert.equal(versionRows[0].payload.version, FIRST_DAY_DISCLOSURE_VERSION)

    const store = new LifeStore(dbPath)
    try {
      assert.equal(hasFirstDayDisclosureVersion(store, 'default'), true)
    } finally {
      store.close()
    }

    const lines = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const disclosureLogs = lines.filter((entry) => entry.kind === 'capture/first-day-disclosure')
    assert.equal(disclosureLogs.length, 1)
    assert.equal(disclosureLogs[0].version, FIRST_DAY_DISCLOSURE_VERSION)
    assert.equal(disclosureLogs[0].auditKey, FIRST_DAY_DISCLOSURE_AUDIT_KEY)
    assert.equal(disclosureLogs[0].upgrade, true)
    assert.equal(disclosureLogs[0].legacyAuditRecorded, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fresh subject gets the current disclosure once and records both legacy and versioned audits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-first-day-v2-fresh-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    seedSubject(dbPath)
    const { ctx, listeners, effects } = fakeHostCtx()
    try {
      apply(ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(listeners, 'sess-A', 1)
      assert.equal(firstDayMessages(first).length, 1, 'fresh subject must receive the disclosure')
      const second = await runPreStep(listeners, 'sess-B', 1)
      assert.equal(firstDayMessages(second).length, 0)
    } finally {
      await disposeAll(effects)
    }

    const audits = readAudit(dbPath)
    const legacyRows = audits.filter((row) => row.event === 'first_day_disclosure')
    assert.equal(legacyRows.length, 1, 'fresh subject keeps legacy first-day evidence for old readers')
    const versionRows = audits.filter((row) => row.event === FIRST_DAY_DISCLOSURE_AUDIT_KEY)
    assert.equal(versionRows.length, 1)
    assert.equal(versionRows[0].payload.version, FIRST_DAY_DISCLOSURE_VERSION)

    const lines = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const disclosureLogs = lines.filter((entry) => entry.kind === 'capture/first-day-disclosure')
    assert.equal(disclosureLogs.length, 1)
    assert.equal(disclosureLogs[0].upgrade, false)
    assert.equal(disclosureLogs[0].legacyAuditRecorded, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rows already carrying the versioned audit never resend, whether or not the legacy row exists', async () => {
  for (const [label, seeded] of [['v2-only', { versioned: true }], ['both', { legacy: true, versioned: true }]]) {
    const dir = mkdtempSync(join(tmpdir(), `life-first-day-v2-${label}-`))
    const dbPath = join(dir, 'life.db')
    const logPath = join(dir, 'events.ndjson')
    try {
      seedSubject(dbPath, seeded)
      const { ctx, listeners, effects } = fakeHostCtx()
      try {
        apply(ctx, { root: dir, subjectId: 'default', logPath })
        const decision = await runPreStep(listeners, 'sess-A', 1)
        assert.equal(firstDayMessages(decision).length, 0, `${label}: versioned audit must suppress resend`)
      } finally {
        await disposeAll(effects)
      }

      const audits = readAudit(dbPath)
      assert.equal(audits.filter((row) => row.event === FIRST_DAY_DISCLOSURE_AUDIT_KEY).length, 1,
        `${label}: no duplicate versioned audit row`)
      assert.equal(audits.filter((row) => row.event === 'first_day_disclosure').length,
        seeded.legacy ? 1 : 0, `${label}: legacy row set must stay unchanged`)
      let logged = ''
      try { logged = readFileSync(logPath, 'utf8') } catch {}
      assert.equal(logged.includes('capture/first-day-disclosure'), false,
        `${label}: no disclosure delivery should be logged`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
