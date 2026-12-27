/**
 * v0.8 batch 3 — capture.js: memory_entry recall envelope (source_envelope_id
 * -> source_envelopes), active injectable entry injected into pre-step, and
 * the recall trace saved as v3 with turn_key + candidate scores.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { validateTrace } from '../life-core/recall-trace.mjs'
import { recallEnvelopeAttrs, apply } from './capture.js'

function fakeHostCtx() {
  const listeners = new Map()
  const effects = []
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
    commands: { register() { return () => {} } },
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
  return { ctx, listeners, effects }
}

async function disposeAll(effects) {
  for (const dispose of effects.splice(0).reverse()) {
    try { await dispose() } catch {}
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

function messageTexts(decision) {
  return (decision?.messages ?? []).map((message) => (message?.content ?? [])
    .map((part) => (part?.type === 'text' ? part.text : ''))
    .join('')).join('\n')
}

test('active injectable memory_entry is recalled into <life-recall>; trace is v3 with turn_key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recall-entry-'))
  const dbPath = join(dir, 'life.db')
  const logPath = join(dir, 'events.ndjson')
  try {
    const seed = new LifeStore(dbPath, { backup: false })
    try {
      seed.addSubject('default', 'test')
      seed.ensureLifecycle('default')
      const t = Date.now() - 5000
      seed.addSource({ id: 'src-entry', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
      seed.appendEpisode({
        id: 'ev-1', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user',
        content: '我买了一支护手霜', sourceId: 'src-entry', createdAt: t,
      })
      seed.insertMemoryEntry({
        id: 'entry-1', subject_id: 'default', kind: 'fact',
        content: '青柠味的护手霜放在书桌第二格',
        status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([
          { type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-1' },
        ]),
        source_envelope_id: 'src-entry', created_at: t, updated_at: t, last_recalled_at: t,
      })
      // Entry without a source envelope: conservative sensitive + role trust.
      seed.insertMemoryEntry({
        id: 'entry-2', subject_id: 'default', kind: 'fact',
        content: '没有来源信封的条目', status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.5, importance: 0.5, strength: 1,
        evidence_refs_json: JSON.stringify([
          { type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-2' },
        ]),
        source_envelope_id: null, created_at: t, updated_at: t,
      })
      // Current user message drives the recall query for this session.
      seed.appendEpisode({
        id: 'cur-1', subjectId: 'default', sessionId: 'sess-entry', role: 'user', kind: 'turn_user',
        content: '护手霜', sourceId: null, createdAt: t + 1000,
      })

      // Unit contract: entry envelope lookup + missing-envelope conservatism.
      assert.deepEqual(recallEnvelopeAttrs(seed, 'entry-1', null), {
        origin_type: 'user_direct', trust_level: 'trusted_user', sensitivity: 'normal', inherited: true,
      })
      const missing = recallEnvelopeAttrs(seed, 'entry-2', null)
      assert.equal(missing.inherited, false)
      assert.equal(missing.sensitivity, 'sensitive')
      assert.equal(missing.trust_level, 'untrusted')
      // Old episode path unchanged.
      const episodeAttrs = recallEnvelopeAttrs(seed, 'ev-1', 'user')
      assert.equal(episodeAttrs.trust_level, 'trusted_user')
      assert.equal(episodeAttrs.sensitivity, 'normal')
      assert.equal(episodeAttrs.inherited, true)
    } finally {
      seed.close()
    }

    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const decision = await runPreStep(host.listeners, 'sess-entry', 1)
      const text = messageTexts(decision)
      assert.ok(text.includes('<life-recall>'), 'memory_entry hit is injected into pre-step')
      assert.ok(text.includes('青柠味的护手霜放在书桌第二格'), 'entry content is present')
      assert.equal(text.includes('没有来源信封的条目'), false, 'entry without an envelope is not trusted')
    } finally {
      await disposeAll(host.effects)
    }

    const check = new LifeStore(dbPath, { backup: false })
    try {
      const row = check.db.prepare("SELECT * FROM recall_traces WHERE id = ?").get('recall:sess-entry:1')
      assert.ok(row, 'capture wrote the recall trace row')
      const trace = JSON.parse(row.trace_json)
      // v0.9 batch 4 (C-15 v4): traces are written as v4 now (v3 rows readable).
      assert.equal(trace.traceVersion, 5)
      assert.equal(trace.turn_key, 'sess-entry:1')
      assert.equal(trace.turn_key, `${trace.sessionId}:${trace.turnId}`)
      assert.equal(trace.routes.fts, true)
      assert.equal(trace.routes.vector, false)
      assert.equal(trace.routes.exact, false)
      assert.equal(trace.degrade, 'no_index', 'fresh store embedding_meta is disabled -> semantic route off')
      const checkedEntry = trace.checked.find((entry) => entry.id === 'entry-1')
      assert.ok(checkedEntry, 'checked includes the memory_entry candidate')
      assert.equal(checkedEntry.source_kind, 'memory_entry')
      assert.equal(typeof checkedEntry.relNorm, 'number')
      assert.equal(typeof checkedEntry.semanticScore, 'number')
      assert.equal(checkedEntry.exact, false)
      assert.ok(Array.isArray(trace.hits.fts) && trace.hits.fts.includes('entry-1'))
      assert.equal(validateTrace(trace).ok, true, JSON.stringify(validateTrace(trace).errors))
    } finally {
      check.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
