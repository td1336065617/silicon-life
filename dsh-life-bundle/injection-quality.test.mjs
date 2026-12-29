/**
 * v2.23.0 注入质量 — capture pre-step 上的四条：
 *  cue 噪声闸 / uncertain 档默认不注入 / 短 cue 抬高门槛 / 同轮近义去重。
 * 走真实 apply() + agent/pre-step，断言日志 + 注入文本 + recall_traces。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { writeUiSettings } from '../life-core/observability.mjs'
import { apply } from './capture.js'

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

function seedBase(dir, seedFn) {
  const seed = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    seed.addSubject('default', 'test')
    seed.ensureLifecycle('default')
    seed.addSource({ id: 'src-q', sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    seedFn(seed)
  } finally { seed.close() }
}

function appendUser(dir, sessionId, id, content, createdAt = Date.now()) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    store.appendEpisode({
      id, subjectId: 'default', sessionId, role: 'user', kind: 'turn_user',
      content, sourceId: null, createdAt,
    })
  } finally { store.close() }
}

function readTrace(dir, sessionId, turn) {
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  try {
    const row = store.db.prepare('SELECT trace_json FROM recall_traces WHERE id = ?').get(`recall:${sessionId}:${turn}`)
    return row ? JSON.parse(row.trace_json) : null
  } finally { store.close() }
}

test('v2.23 pre-step: a 寒暄 cue skips recall entirely (no <life-recall>, reason cue_noise trace)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-injection-quality-noise-'))
  const logPath = join(dir, 'events.ndjson')
  try {
    const t = Date.now() - 50000
    seedBase(dir, (seed) => {
      // evidence refs must point at a live episode or _entryEvidenceLive drops the entry.
      seed.appendEpisode({ id: 'ev-1', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user', content: '我买了水果', sourceId: 'src-q', createdAt: t })
      seed.insertMemoryEntry({
        id: 'entry-1', subject_id: 'default', kind: 'fact',
        content: '青柠味的护手霜放在书桌第二格', status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-1' }]),
        source_envelope_id: 'src-q', created_at: t, updated_at: t, last_recalled_at: t,
      })
      seed.appendEpisode({
        id: 'q-1', subjectId: 'default', sessionId: 'sess-q', role: 'user', kind: 'turn_user',
        content: '好的', sourceId: null, createdAt: t + 1000,
      })
    })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const skipped = await runPreStep(host.listeners, 'sess-q', 1)
      const skippedText = messageTexts(skipped)
      assert.equal(skippedText.includes('<life-recall>'), false, 'a 寒暄 cue must not inject a recall block')
      const trace = readTrace(dir, 'sess-q', 1)
      assert.ok(trace, 'a cue_noise trace row is written')
      assert.equal(trace.reason, 'cue_noise')
      assert.deepEqual(trace.injected, [])
      assert.deepEqual(trace.selected, [])
      const logText = readFileSync(logPath, 'utf8')
      assert.ok(logText.includes('"capture/recall-skipped"'))
      assert.ok(logText.includes('"reason":"cue_noise"'))

      // 真问题（短但不在噪声表里）照常召回。
      appendUser(dir, 'sess-q', 'q-2', '护手霜', Date.now() - 1000)
      const real = await runPreStep(host.listeners, 'sess-q', 2)
      const realText = messageTexts(real)
      assert.ok(realText.includes('<life-recall>'), 'a normal short question still recalls')
      assert.ok(realText.includes('青柠味的护手霜放在书桌第二格'))
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.23 pre-step: uncertain tier is filtered by default and allowed when allowUncertain=true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-injection-quality-tier-'))
  const logPath = join(dir, 'events.ndjson')
  try {
    const t = Date.now() - 50000
    seedBase(dir, (seed) => {
      // evidence refs must point at a live episode or _entryEvidenceLive drops the entry.
      seed.appendEpisode({ id: 'ev-1', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user', content: '我买了水果', sourceId: 'src-q', createdAt: t })
      seed.insertMemoryEntry({
        id: 'entry-1', subject_id: 'default', kind: 'fact',
        content: '青柠味的护手霜放在书桌第二格', status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-1' }]),
        source_envelope_id: 'src-q', created_at: t, updated_at: t, last_recalled_at: t,
      })
      seed.appendEpisode({
        id: 'ep-corrected', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user',
        content: '旧说法：护手霜是薄荷味的', sourceId: 'src-q', createdAt: t,
      })
      seed.correctEpisode('ep-corrected', '新说法：护手霜是青柠味的')
      seed.appendEpisode({
        id: 'q-1', subjectId: 'default', sessionId: 'sess-t', role: 'user', kind: 'turn_user',
        content: '护手霜', sourceId: null, createdAt: t + 1000,
      })
    })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const first = await runPreStep(host.listeners, 'sess-t', 1)
      const firstText = messageTexts(first)
      assert.ok(firstText.includes('<life-recall>'))
      assert.ok(firstText.includes('青柠味的护手霜放在书桌第二格'), 'stable entry still injects')
      assert.equal(firstText.includes('新说法：护手霜是青柠味的'), false, 'uncertain (corrected) episode is filtered')
      const trace = readTrace(dir, 'sess-t', 1)
      assert.ok(trace.suppressed.some((item) => item.id === 'ep-corrected' && item.reason === 'uncertain_tier'),
        'trace.suppressed records {id, reason:uncertain_tier}')
      const logText = readFileSync(logPath, 'utf8')
      assert.ok(logText.includes('"capture/recall-quality-filtered"'))

      // owner 打开 allowUncertain -> 下一条新 cue（换会话避开冷却）放行。
      writeUiSettings(dir, { recallQuality: { allowUncertain: true } })
      appendUser(dir, 'sess-t2', 'q-2', '护手霜', Date.now() - 1000)
      const second = await runPreStep(host.listeners, 'sess-t2', 1)
      const secondText = messageTexts(second)
      assert.ok(secondText.includes('新说法：护手霜是青柠味的'), 'allowUncertain=true lets the uncertain episode in')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.23 pre-step: a short cue raises the admission floor (0.5 half-match blocked, allowed with floor 0.5)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-injection-quality-floor-'))
  const logPath = join(dir, 'events.ndjson')
  try {
    const t = Date.now() - 50000
    seedBase(dir, (seed) => {
      // evidence refs must point at a live episode or _entryEvidenceLive drops the entry.
      seed.appendEpisode({ id: 'ev-1', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user', content: '我买了水果', sourceId: 'src-q', createdAt: t })
      // cue "护手霜" tokens = 护手 / 手霜; content has only 手霜 -> relevance 0.5.
      seed.insertMemoryEntry({
        id: 'entry-half', subject_id: 'default', kind: 'fact',
        content: '这个手霜很好用', status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-1' }]),
        source_envelope_id: 'src-q', created_at: t, updated_at: t, last_recalled_at: t,
      })
      seed.appendEpisode({
        id: 'q-1', subjectId: 'default', sessionId: 'sess-f', role: 'user', kind: 'turn_user',
        content: '护手霜', sourceId: null, createdAt: t + 1000,
      })
    })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const blocked = await runPreStep(host.listeners, 'sess-f', 1)
      assert.equal(messageTexts(blocked).includes('<life-recall>'), false,
        'a 0.5 relevance hit on a short cue is below the 0.62 floor')
      const trace = readTrace(dir, 'sess-f', 1)
      assert.equal(trace.reason, 'relevance_below_floor')

      writeUiSettings(dir, { recallQuality: { shortCueFloor: 0.5 } })
      appendUser(dir, 'sess-f', 'q-2', '护手霜', Date.now() - 1000)
      const allowed = await runPreStep(host.listeners, 'sess-f', 2)
      assert.ok(messageTexts(allowed).includes('这个手霜很好用'), 'floor 0.5 lets the same hit through')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.23 pre-step: near-duplicate contents keep only the first; distinct content stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-injection-quality-dup-'))
  const logPath = join(dir, 'events.ndjson')
  try {
    const t = Date.now() - 50000
    seedBase(dir, (seed) => {
      // evidence refs must point at a live episode or _entryEvidenceLive drops the entry.
      seed.appendEpisode({ id: 'ev-1', subjectId: 'default', sessionId: 'sess-other', role: 'user', kind: 'turn_user', content: '我买了水果', sourceId: 'src-q', createdAt: t })
      seed.insertMemoryEntry({
        id: 'entry-a', subject_id: 'default', kind: 'fact',
        content: '青柠味的护手霜放在书桌第二格', status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-1' }]),
        source_envelope_id: 'src-q', created_at: t, updated_at: t, last_recalled_at: t,
      })
      seed.insertMemoryEntry({
        id: 'entry-b', subject_id: 'default', kind: 'fact',
        content: '青柠味护手霜放在书桌第二格', status: 'active', derivation: 'direct', injectable: 1,
        confidence: 0.9, importance: 0.8, strength: 0.9,
        evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ev-1' }, { type: 'candidate', id: 'cand-2' }]),
        source_envelope_id: 'src-q', created_at: t, updated_at: t, last_recalled_at: t,
      })
      seed.appendEpisode({
        id: 'q-1', subjectId: 'default', sessionId: 'sess-d', role: 'user', kind: 'turn_user',
        content: '护手霜', sourceId: null, createdAt: t + 1000,
      })
    })
    const host = fakeHostCtx()
    try {
      apply(host.ctx, { root: dir, subjectId: 'default', logPath })
      const decision = await runPreStep(host.listeners, 'sess-d', 1)
      const text = messageTexts(decision)
      const aIn = text.includes('青柠味的护手霜放在书桌第二格')
      const bIn = text.includes('青柠味护手霜放在书桌第二格')
      assert.equal((aIn ? 1 : 0) + (bIn ? 1 : 0), 1, 'exactly one of the near-duplicates is injected')
      assert.ok(text.includes('<life-recall>'))
      const trace = readTrace(dir, 'sess-d', 1)
      assert.ok(trace.suppressed.some((item) => item.reason === 'near_duplicate'), 'reason recorded in trace')
    } finally {
      await disposeAll(host.effects)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
