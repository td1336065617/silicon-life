/**
 * NFR-03 成本/递归上限与补写限速（审计一般项 G1/G2 + 补写限速）回归测试。
 * 覆盖：
 *  - ModelBudget 滚动窗口 calls/tokens、日 phase 上限、settle 真实 usage、
 *    0600 原子持久化与损坏重置、`capture/budget-skip` 事件字段；
 *  - LifeCore / diary-policy 在预算耗尽时不调模型、不写库；
 *  - encode 候选数与 consolidate 候选数截断（深度上限）；
 *  - BackfillLimiter 日上限/最小间隔/持久化，及 runDiaryPolicy 达到上限后
 *    跳过补写、次日恢复；预算耗尽时日记/反思同样跳过。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { LifeCore } from './core.mjs'
import { planDiaryWindow, runDiaryPolicy, runReflection, writeDiaryForWindow } from './diary-policy.mjs'
import {
  BACKFILL_STATE_FILE,
  DEFAULT_BACKFILL_LIMITS,
  DEFAULT_MODEL_BUDGET_LIMITS,
  ModelBudget,
  MODEL_BUDGET_STATE_FILE,
  BackfillLimiter,
  estimateTokens,
  localDayKey,
  resolveBackfillLimits,
  resolveLoopLimits,
  resolveModelBudgetLimits,
  tokensFromUsage,
} from './budget.mjs'

const at = (y, m, d, h = 12, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s, 0).getTime()

function seedEpisodes(store, subjectId, rows) {
  for (const row of rows) {
    store.appendEpisode({
      id: row.id, subjectId, sessionId: row.sessionId ?? 's1', turnId: row.turnId ?? null,
      content: row.content ?? `内容 ${row.id}`, createdAt: row.createdAt, sourceId: row.sourceId ?? null,
      kind: 'message', role: row.role ?? 'user',
    })
  }
}

test('ModelBudget: rolling window counts calls/tokens and denies with capture/budget-skip', () => {
  const logs = []
  let t = 1_800_000_000_000
  const budget = new ModelBudget({
    limits: { windowMs: 60_000, maxCalls: 2, maxTokens: 1000 },
    now: () => t,
    log: (kind, data) => logs.push({ kind, ...data }),
  })
  const first = budget.tryConsume({ phase: 'encode', tokens: 100 })
  assert.equal(first.allowed, true)
  assert.equal(first.used.calls, 1)
  const second = budget.tryConsume({ phase: 'encode', tokens: 200 })
  assert.equal(second.allowed, true)
  assert.deepEqual(second.used, { calls: 2, tokens: 300 })

  const third = budget.tryConsume({ phase: 'encode', tokens: 1 })
  assert.equal(third.allowed, false)
  assert.equal(third.code, 'budget_exceeded')
  assert.equal(third.reason, 'max_calls')
  assert.deepEqual(third.used, { calls: 2, tokens: 300 })
  assert.equal(third.limit.calls, 2)
  assert.equal(third.limit.tokens, 1000)
  assert.equal(third.windowMs, 60_000)
  assert.equal(third.window, '1m')
  const skip = logs.find((entry) => entry.kind === 'capture/budget-skip')
  assert.ok(skip, 'a denied call must log capture/budget-skip')
  assert.equal(skip.phase, 'encode')
  assert.deepEqual(skip.used, { calls: 2, tokens: 300 })
  assert.equal(skip.limit.calls, 2)
  assert.equal(skip.window, '1m')
  assert.equal(skip.windowMs, 60_000)

  // Rolling window: once the old entries fall out, calls are allowed again.
  t += 60_001
  const afterWindow = budget.tryConsume({ phase: 'encode', tokens: 10 })
  assert.equal(afterWindow.allowed, true)
  assert.deepEqual(budget.usage(), {
    calls: 1, tokens: 10, byPhase: { encode: 1 }, windowMs: 60_000, day: localDayKey(t),
  })

  // Token limit is enforced independently of the call limit.
  const tokenBudget = new ModelBudget({ limits: { maxCalls: 10, maxTokens: 250 }, now: () => t })
  assert.equal(tokenBudget.tryConsume({ phase: 'diary', tokens: 200 }).allowed, true)
  const overTokens = tokenBudget.tryConsume({ phase: 'diary', tokens: 100 })
  assert.equal(overTokens.allowed, false)
  assert.equal(overTokens.reason, 'max_tokens')
  assert.equal(overTokens.used.tokens, 200)
  assert.equal(overTokens.limit.tokens, 250)
})

test('ModelBudget: settle reconciles with real usage and state persists 0600 atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-budget-'))
  try {
    const t = at(2026, 12, 24, 10, 0)
    const budget = new ModelBudget({ root: dir, limits: { maxCalls: 5, maxTokens: 1000 }, now: () => t })
    const gate = budget.tryConsume({ phase: 'diary', tokens: 10 })
    assert.equal(gate.allowed, true)
    budget.settle(gate.ticket, 123)

    const file = join(dir, MODEL_BUDGET_STATE_FILE)
    assert.equal(existsSync(file), true)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries[0].tokens, 123)

    // A fresh instance (restart) reloads the same state.
    const reloaded = new ModelBudget({ root: dir, limits: { maxCalls: 5, maxTokens: 1000 }, now: () => t })
    assert.equal(reloaded.usage().calls, 1)
    assert.equal(reloaded.usage().tokens, 123)

    // Corrupt state resets to empty and logs, never throws.
    writeFileSync(file, '{ not json', { mode: 0o600 })
    const logs = []
    const corrupt = new ModelBudget({
      root: dir, now: () => t, log: (kind, data) => logs.push({ kind, ...data }),
    })
    assert.equal(corrupt.usage().calls, 0)
    assert.ok(logs.some((entry) => entry.kind === 'capture/budget-state-corrupt'))

    // No root => in-memory only, no file written.
    const memoryOnly = new ModelBudget({ limits: { maxCalls: 3 }, now: () => t })
    memoryOnly.tryConsume({ phase: 'encode', tokens: 1 })
    assert.equal(memoryOnly.usage().calls, 1)
    assert.equal(readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ModelBudget: per-day phase caps (consolidate/reflection) reset on the next local day', () => {
  let t = at(2026, 12, 24, 10, 0)
  const logs = []
  const budget = new ModelBudget({
    limits: {
      windowMs: 24 * 60 * 60 * 1000, maxCalls: 100, maxTokens: 1_000_000,
      maxConsolidationsPerDay: 2, maxReflectionsPerDay: 1,
    },
    now: () => t,
    log: (kind, data) => logs.push({ kind, ...data }),
  })
  assert.equal(budget.tryConsume({ phase: 'consolidate', tokens: 10 }).allowed, true)
  assert.equal(budget.tryConsume({ phase: 'consolidate', tokens: 10 }).allowed, true)
  const third = budget.tryConsume({ phase: 'consolidate', tokens: 10 })
  assert.equal(third.allowed, false)
  assert.equal(third.reason, 'daily_phase_limit')
  assert.equal(third.window, 'day')
  assert.equal(third.used.calls, 2)
  assert.equal(third.limit.calls, 2)

  assert.equal(budget.tryConsume({ phase: 'reflection', tokens: 10 }).allowed, true)
  const refl = budget.tryConsume({ phase: 'reflection', tokens: 10 })
  assert.equal(refl.allowed, false)
  assert.equal(refl.reason, 'daily_phase_limit')
  assert.equal(refl.phase, 'reflection')

  // Same rolling window but the next local day: the phase cap resets.
  t = at(2026, 12, 25, 2, 0)
  assert.equal(budget.tryConsume({ phase: 'consolidate', tokens: 10 }).allowed, true)
  assert.equal(budget.tryConsume({ phase: 'reflection', tokens: 10 }).allowed, true)
  assert.equal(logs.filter((entry) => entry.kind === 'capture/budget-skip').length, 2)
})

test('budget helpers: estimateTokens chars/4, usage snake/camel, env + option resolution', () => {
  assert.equal(estimateTokens('a'.repeat(40)), 10)
  assert.equal(estimateTokens({ a: 'bbbb' }), Math.ceil(JSON.stringify({ a: 'bbbb' }).length / 4))
  assert.equal(tokensFromUsage({ totalTokens: 42.2 }), 43)
  assert.equal(tokensFromUsage({ inputTokens: 10, outputTokens: 5 }), 15)
  assert.equal(tokensFromUsage({ prompt_tokens: 7, completion_tokens: 3 }), 10)
  assert.equal(tokensFromUsage(null), null)
  assert.equal(tokensFromUsage({ other: 1 }), null)

  const fromEnv = resolveModelBudgetLimits({}, {
    LIFE_MODEL_BUDGET_MAX_CALLS: '7',
    LIFE_MODEL_BUDGET_MAX_TOKENS: '900',
    LIFE_MODEL_BUDGET_WINDOW_MS: '60000',
    LIFE_MODEL_BUDGET_MAX_CONSOLIDATIONS_PER_DAY: '4',
    LIFE_MODEL_BUDGET_MAX_REFLECTIONS_PER_DAY: '3',
  })
  assert.equal(fromEnv.maxCalls, 7)
  assert.equal(fromEnv.maxTokens, 900)
  assert.equal(fromEnv.windowMs, 60_000)
  assert.equal(fromEnv.maxConsolidationsPerDay, 4)
  assert.equal(fromEnv.maxReflectionsPerDay, 3)
  // options win over env, 0 is honoured (never call the model).
  const fromOptions = resolveModelBudgetLimits(
    { maxCalls: 0, maxTokens: 5 }, { LIFE_MODEL_BUDGET_MAX_CALLS: '7' },
  )
  assert.equal(fromOptions.maxCalls, 0)
  assert.equal(fromOptions.maxTokens, 5)
  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxCalls, 300)
  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxTokens, 500_000)
  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxConsolidationsPerDay, 24)
  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxReflectionsPerDay, 24)

  const loops = resolveLoopLimits({}, { LIFE_MAX_CANDIDATES_PER_ENCODE: '9', LIFE_MAX_CONSOLIDATE_CANDIDATES: '11' })
  assert.equal(loops.maxCandidatesPerEncode, 9)
  assert.equal(loops.maxConsolidateCandidates, 11)
  assert.equal(loops.maxEncodeEpisodesPerRun, 50)

  const backfill = resolveBackfillLimits({}, { LIFE_DIARY_BACKFILL_MAX_PER_DAY: '4', LIFE_DIARY_BACKFILL_MIN_INTERVAL_MS: '1000' })
  assert.equal(backfill.maxPerDay, 4)
  assert.equal(backfill.minIntervalMs, 1000)
  assert.equal(DEFAULT_BACKFILL_LIMITS.maxPerDay, 12)
  assert.equal(DEFAULT_BACKFILL_LIMITS.minIntervalMs, 60_000)
})

test('LifeCore: exhausted budget skips the model and writes nothing; denials never throw', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  const t = at(2026, 12, 24, 10, 0)
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '用户：预算测试。', createdAt: t })
  const logs = []
  let modelCalls = 0
  const model = {
    async extractCandidates() { modelCalls += 1; return [{ kind: 'fact', content: '不应写入', confidence: 1 }] },
    async consolidate() { modelCalls += 1; return { promote: [], reject: [] } },
    async writeDiary() { modelCalls += 1; return '不应写入的日记。' },
    async reflect() { modelCalls += 1; return { text: '不应写入。', selfState: 'x', diff: {} } },
  }
  const budget = new ModelBudget({
    limits: { maxCalls: 0 }, now: () => t,
    log: (kind, data) => logs.push({ kind, ...data }),
  })
  const core = new LifeCore(store, model, { budget, now: () => t })

  const encoded = await core.encodeEpisode('e1')
  assert.equal(encoded.budgetExceeded, true)
  assert.equal(encoded.reason, 'budget_exceeded')
  assert.deepEqual(encoded.candidateIds, [])
  const consolidated = await core.consolidate('s1')
  assert.equal(consolidated.budgetExceeded, true)
  assert.deepEqual(consolidated.promote, [])
  const day = localDayKey(t)
  const diary = await core.writeDiary('s1', day)
  assert.equal(diary.reason, 'budget_exceeded')
  assert.equal(diary.blocked, true)
  assert.equal(diary.text, '')
  const reflected = await core.reflect('s1', day)
  assert.equal(reflected.reason, 'budget_exceeded')
  assert.equal(reflected.blocked, true)

  assert.equal(modelCalls, 0, 'no model method may be called once the budget is exhausted')
  assert.equal(store.count('encoding_candidates'), 0)
  assert.equal(store.count('diary_entries'), 0)
  assert.equal(store.count('reflections'), 0)
  assert.equal(store.count('self_state_versions'), 0)
  const skips = logs.filter((entry) => entry.kind === 'capture/budget-skip')
  assert.deepEqual(skips.map((entry) => entry.phase).sort(), ['consolidate', 'diary', 'encode', 'reflection'])
  for (const entry of skips) {
    assert.equal(entry.window, '24h')
    assert.equal(entry.limit.calls, 0)
    assert.equal(entry.used.calls, 0)
  }
  store.close()
})

test('LifeCore depth bounds: encode truncates candidates at K and consolidate passes at most M candidates', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: '用户：深度上限。', createdAt: at(2026, 12, 24, 10, 0) })
  const many = Array.from({ length: 70 }, (_, index) => ({
    kind: 'fact', content: `候选 ${index}`, confidence: 0.5,
  }))
  const core = new LifeCore(store, { async extractCandidates() { return many } })
  const encoded = await core.encodeEpisode('e1')
  assert.equal(encoded.candidateIds.length, 50, 'a single encode writes at most 50 candidates')
  assert.equal(encoded.truncatedCandidates, 20)
  assert.equal(store.count('encoding_candidates'), 50)
  store.close()

  // Configurable K (options) + consolidate candidate cap (M).
  const store2 = new LifeStore(':memory:')
  store2.addSubject('s1', 'test')
  store2.appendEpisode({ id: 'e1', subjectId: 's1', content: '用户：配置上限。', createdAt: at(2026, 12, 24, 10, 0) })
  for (let index = 0; index < 6; index += 1) {
    store2.addCandidate({
      id: `c${index}`, subjectId: 's1', kind: 'fact', content: `候选${index}`,
      confidence: 0.5, createdAt: 1000 + index,
    })
  }
  let seenIds = null
  const core2 = new LifeCore(store2, {
    async extractCandidates() { return many },
    async consolidate({ candidates }) {
      seenIds = candidates.map((candidate) => candidate.id)
      return { promote: seenIds, reject: [] }
    },
  }, { maxCandidatesPerEncode: 3, maxConsolidateCandidates: 4 })
  const encoded2 = await core2.encodeEpisode('e1')
  assert.equal(encoded2.candidateIds.length, 3, 'the K option bounds one encode to 3 candidates')
  assert.equal(encoded2.truncatedCandidates, 67)
  assert.equal(store2.count('encoding_candidates'), 9)
  const consolidated2 = await core2.consolidate('s1')
  assert.deepEqual(seenIds, ['c0', 'c1', 'c2', 'c3'], 'consolidate passes at most M candidates (oldest first)')
  assert.equal(consolidated2.promote.length, 4)
  assert.equal(store2.listCandidates('s1', 'candidate').length, 5)
  store2.close()
})

test('BackfillLimiter: daily cap, min interval, persistence and day rollover', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-backfill-limit-'))
  try {
    let t = at(2026, 12, 24, 10, 0)
    const limiter = new BackfillLimiter({
      root: dir, maxPerDay: 2, minIntervalMs: 1000, now: () => t,
    })
    assert.equal(limiter.allow(t).allowed, true)
    limiter.record(t)
    const tooSoon = limiter.allow(t + 500)
    assert.equal(tooSoon.allowed, false)
    assert.equal(tooSoon.reason, 'min_interval')
    assert.equal(tooSoon.nextAllowedAt, t + 1000)
    assert.equal(tooSoon.retryAfterMs, 500)
    assert.equal(limiter.allow(t + 1000).allowed, true)
    limiter.record(t + 1000)
    const capped = limiter.allow(t + 5000)
    assert.equal(capped.allowed, false)
    assert.equal(capped.reason, 'daily_cap')
    assert.equal(capped.used, 2)
    assert.equal(capped.limit, 2)

    const file = join(dir, BACKFILL_STATE_FILE)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      version: 1, updatedAt: t, day: '2026-12-24', count: 2, lastAt: t + 1000,
    })

    // A restart keeps today's count (persisted), so the cap still holds.
    const reloaded = new BackfillLimiter({ root: dir, maxPerDay: 2, minIntervalMs: 1000, now: () => t + 6000 })
    assert.equal(reloaded.allow(t + 6000).allowed, false)
    assert.equal(reloaded.allow(t + 6000).reason, 'daily_cap')

    // Next local day: count resets and backfill resumes.
    t = at(2026, 12, 25, 9, 0)
    const nextDay = reloaded.allow(t)
    assert.equal(nextDay.allowed, true)
    assert.equal(nextDay.used, 0)
    assert.equal(nextDay.day, '2026-12-25')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('diary-policy: exhausted budget skips diary and reflection model calls without writing', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  const t = at(2026, 12, 24, 10, 0)
  seedEpisodes(store, 'u1', [
    { id: 'e1', createdAt: t, content: '用户：把预算关掉再试试。' },
    { id: 'e2', createdAt: t + 60_000, content: '用户：不要调用模型。' },
  ])
  let diaryCalls = 0
  let reflectCalls = 0
  const model = {
    async writeDiary() { diaryCalls += 1; return '我记下了不该写的内容。' },
    async reflect() { reflectCalls += 1; return { text: '不该写。', selfState: '', diff: {} } },
  }
  const budget = new ModelBudget({ limits: { maxCalls: 0 } })
  const now = t + 30 * 60 * 1000
  const plan = planDiaryWindow({
    subjectId: 'u1', now, episodes: store.listEpisodes('u1'), existingDiaries: [],
  })
  assert.equal(plan.due, true)
  const direct = await writeDiaryForWindow({
    store, model, subjectId: 'u1', plan, now, budget,
  })
  assert.equal(direct.written, false)
  assert.equal(direct.reason, 'budget_exceeded')
  assert.equal(direct.budgetExceeded, true)

  // Reflection with the same budget: a valid diary exists but the call is skipped.
  store.addDiary({
    id: 'd1', subjectId: 'u1', day: '2026-12-24', text: '我记下用户先验证预算再谈反思。',
    sourceRefs: ['e1'], createdAt: now,
  })
  const reflection = await runReflection({
    store, model, subjectId: 'u1', day: '2026-12-24', now: at(2026, 12, 24, 23, 30), budget,
  })
  assert.equal(reflection.reflected, false)
  assert.equal(reflection.reason, 'budget_exceeded')
  assert.equal(diaryCalls, 0)
  assert.equal(reflectCalls, 0)
  assert.equal(store.count('reflections'), 0)
  assert.equal(store.count('self_state_versions'), 0)

  const policy = await runDiaryPolicy({
    store, model, subjectId: 'u1', now: at(2026, 12, 24, 23, 35), budget,
  })
  assert.equal(policy.diary.written, false)
  assert.equal(policy.reflection.reflected, false)
  assert.equal(diaryCalls, 0)
  assert.equal(reflectCalls, 0)
  store.close()
})

test('runDiaryPolicy backfill limiter: capped after the daily limit, resumes the next day', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('u2', 'test')
  const day = at(2026, 3, 10, 10, 0)
  seedEpisodes(store, 'u2', [
    { id: 'w1a', sessionId: 's1', createdAt: day, content: '用户：第一个窗口的第一句。' },
    { id: 'w1b', sessionId: 's1', createdAt: day + 60_000, content: '用户：第一个窗口的第二句。' },
    { id: 'w2a', sessionId: 's1', createdAt: day + 2 * 3600_000, content: '用户：第二个窗口的第一句。' },
    { id: 'w2b', sessionId: 's1', createdAt: day + 2 * 3600_000 + 60_000, content: '用户：第二个窗口的第二句。' },
  ])
  let diaryCalls = 0
  let reflectCalls = 0
  const model = {
    async writeDiary({ episodes }) {
      diaryCalls += 1
      return `我记下这个窗口里的 ${episodes.length} 段对话，先记来源再下结论。`
    },
    async reflect() {
      reflectCalls += 1
      return { text: '安静时回看今天的日记，我只依据有来源的记录。', selfState: '', diff: {}, evidence: [], relationships: [] }
    },
  }
  const limiter = new BackfillLimiter({ maxPerDay: 1, minIntervalMs: 0 })
  const now1 = day + 2 * 3600_000 + 60_000 + 15 * 60_000 + 1000

  const first = await runDiaryPolicy({ store, model, subjectId: 'u2', now: now1, backfillLimiter: limiter })
  assert.equal(first.diary.written, true)
  assert.equal(diaryCalls, 1)

  const second = await runDiaryPolicy({ store, model, subjectId: 'u2', now: now1 + 60_000, backfillLimiter: limiter })
  assert.equal(second.diary.written, false)
  assert.equal(second.diary.reason, 'backfill_capped')
  assert.equal(second.diary.cap.reason, 'daily_cap')
  assert.equal(second.diary.cap.used, 1)
  assert.equal(second.diary.cap.limit, 1)
  assert.equal(diaryCalls, 1, 'the capped window must not call the diary model')

  // Next day: the cap resets and the still-uncovered window is written.
  const nextDay = at(2026, 3, 11, 9, 0)
  const third = await runDiaryPolicy({ store, model, subjectId: 'u2', now: nextDay, backfillLimiter: limiter })
  assert.equal(third.diary.written, true)
  assert.equal(diaryCalls, 2)
  assert.equal(limiter.snapshot(nextDay).count, 1)
  assert.equal(store.count('diary_entries'), 2)
  assert.ok(reflectCalls >= 1, 'reflection is still evaluated when the diary backfill is capped')
  store.close()
})

test('FR-56 §4.4 (v2.2: default 3): process_model budget phase — default 3/day, env/option override, 4th denied by daily_phase_limit', () => {
  assert.equal(DEFAULT_MODEL_BUDGET_LIMITS.maxProcessModelCallsPerDay, 3)
  assert.equal(resolveModelBudgetLimits({}, {}).maxProcessModelCallsPerDay, 3)
  assert.equal(resolveModelBudgetLimits({}, { LIFE_MODEL_BUDGET_MAX_PROCESS_MODEL_PER_DAY: '5' }).maxProcessModelCallsPerDay, 5)
  assert.equal(resolveModelBudgetLimits({ maxProcessModelCallsPerDay: 7 }, { LIFE_MODEL_BUDGET_MAX_PROCESS_MODEL_PER_DAY: '5' }).maxProcessModelCallsPerDay, 7)
  // Explicit 0: never allow a process_model call.
  assert.equal(resolveModelBudgetLimits({ maxProcessModelCallsPerDay: 0 }, {}).maxProcessModelCallsPerDay, 0)

  let t = at(2026, 12, 28, 10, 0)
  const logs = []
  // No caller exists in v2.0.0: only this direct unit consumes the phase.
  const budget = new ModelBudget({
    limits: { maxCalls: 100, maxTokens: 100_000 },
    now: () => t,
    log: (kind, data) => logs.push({ kind, ...data }),
  })
  const first = budget.tryConsume({ phase: 'process_model', tokens: 10 })
  const second = budget.tryConsume({ phase: 'process_model', tokens: 10 })
  const third = budget.tryConsume({ phase: 'process_model', tokens: 10 })
  assert.equal(first.allowed, true)
  assert.equal(first.limit.perDay, 3)
  assert.equal(second.allowed, true)
  assert.equal(third.allowed, true)
  const fourth = budget.tryConsume({ phase: 'process_model', tokens: 10 })
  assert.equal(fourth.allowed, false)
  assert.equal(fourth.reason, 'daily_phase_limit')
  assert.equal(fourth.phase, 'process_model')
  assert.equal(fourth.window, 'day')
  assert.equal(fourth.used.calls, 3)
  assert.equal(fourth.limit.calls, 3)
  assert.equal(fourth.limit.perDay, 3)
  assert.equal(fourth.detail.day, localDayKey(t))
  // peek mirrors the same cap without consuming.
  const peeked = budget.peek({ phase: 'process_model', tokens: 10 })
  assert.equal(peeked.allowed, false)
  assert.equal(peeked.reason, 'daily_phase_limit')
  assert.equal(peeked.limit.perDay, 3)
  // settle only reconciles tokens; the phase cap stays 2 on the next day.
  const settled = budget.settle(first.ticket, 25)
  assert.equal(settled.tokens, 25)
  t = at(2026, 12, 29, 9, 0)
  assert.equal(budget.tryConsume({ phase: 'process_model', tokens: 10 }).allowed, true)
  // Other phases are not capped by process_model's limit.
  assert.equal(budget.tryConsume({ phase: 'consolidate', tokens: 10 }).allowed, true)
  assert.equal(logs.filter((entry) => entry.kind === 'capture/budget-skip').length, 1)
  assert.equal(budget.usage(t).byPhase.process_model, 1)
})
