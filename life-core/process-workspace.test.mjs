/**
 * v2.1.0 FR-62 (C-32) + FR-64 workspace entry: read-time finite workspace,
 * guard/evidence/limit/expiry, opaque envelopes, conflict tickets, owner
 * four-way resolution, manual_review semantics, panel filtering, no-injection
 * boundary and the 3210 workspace card.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { LifeCore } from './core.mjs'
import { WriterLease } from './writer-lease.mjs'
import { createLifeUiServer } from './ui.mjs'
import { writeProcessSwitches, markProcessesNoticeSeen, runProcess } from './process-runner.mjs'
import { metacognitionHandler, applyOpenConflict, buildConflictOps } from './process-metacognition.mjs'
import { assembleWorkspace, WORKSPACE_LIMITS, CONFLICT_CHOICES } from './process-workspace.mjs'
import { writeUiSettings } from './observability.mjs'
import { selectHabitHint } from './habit-hint.mjs'
import { servePage, settle, textOf, makeHarness } from './ui-dom-harness.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const DAY = 86_400_000
const TOKEN = 'ui-workspace-test-token-2026'

function fakeLease() {
  return { held: true, epoch: 1, assertHeld() {}, commit(key, fn) { return { ok: true, duplicate: false, result: fn(), commitKey: key } } }
}

function setup(t, { workspace = true, hints = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'life-workspace-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  if (workspace) writeUiSettings(dir, { workspace: { enabled: true }, ...(hints ? { hints: { enabled: true, noticeSeenAt: NOW } } : {}) })
  writeProcessSwitches(dir, { processes: true, heartbeat: true }, { now: NOW })
  markProcessesNoticeSeen(store, 'default', { root: dir, now: NOW })
  for (const id of ['e1', 'e2', 'e3', 'e4']) {
    store.appendEpisode({ id, subjectId: 'default', sessionId: 's1', turnId: 't1', kind: 'message', role: 'user', content: 'RAW_EPISODE_TEXT_SECRET', createdAt: NOW - 50_000 })
  }
  return { dir, store }
}

function countTables(store) {
  const out = {}
  for (const table of ['memory_entries', 'owner_authorizations', 'identity_contracts', 'lifecycle_states', 'recall_traces', 'context_tags']) {
    try { out[table] = store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n } catch { out[table] = null }
  }
  return out
}

function addAffect(store, overrides = {}) {
  store.addAffectMarker({
    id: 'aff-1', subjectId: 'default', kind: 'warmth', intensity: 0.8,
    causeSummary: 'SECRET_CAUSE_SUMMARY_TEXT', evidenceRefs: ['episode:e1'],
    createdAt: NOW - 1000, expiresAt: NOW + DAY, ...overrides,
  })
}

function addRelationship(store, { id = 'rel-1', reviewNeeded = 1, evidence = [['episode:e1', 'support'], ['episode:e2', 'oppose']] } = {}) {
  store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES (?, 'default', 'alice', 'SECRET_RELATIONSHIP_SUMMARY', '[]', ?, ?, ?, ?, 2)`)
    .run(id, NOW - 2000, evidence.length, reviewNeeded, reviewNeeded ? '存在不同说法' : null)
  for (const [ref, polarity] of evidence) {
    store.db.prepare(`INSERT INTO relationship_evidence (id, subject_id, relationship_id, evidence_kind, evidence_ref, source_key, polarity, observed_at, state, created_at)
      VALUES (?, 'default', ?, 'episode', ?, ?, ?, ?, 'active', ?)`)
      .run(`ev-${id}-${ref}-${polarity}`, id, ref, `k-${id}-${ref}`, polarity, NOW - 3000, NOW - 3000)
  }
}

function addSelfCandidate(store) {
  store.writeSelfState({
    subjectId: 'default', layer: 'slow', text: 'SECRET_SELF_STATE_TEXT', source: 'process:narrative',
    evidenceRefs: ['episode:e1'], diff: { changed_facets: ['autobiography'] }, createdAt: NOW - 1000,
  })
}

function addQualifyingHabit(store) {
  store.db.prepare(`INSERT INTO habit_patterns
    (id, subject_id, cue, action, result, strength, use_count, success_count, failure_count,
     corrected_count, last_outcome, last_outcome_at, last_used_at, updated_at, created_at)
    VALUES ('habit-h1', 'default', '咖啡', '散步', ?, 0.85, 5, 3, 0, 0, 'success', ?, ?, ?, ?)`).run(
    JSON.stringify({ v: 1, paramsVersion: 'habit-v2', paramsHash: 'h', context: { time_band: 'morning' }, evidenceRefs: ['episode:e1', 'episode:e2', 'episode:e3'], evidenceState: 'active', guardTouched: false }),
    NOW - 2000, NOW - 1000, NOW - 1000, NOW - 10_000)
}

test('switch off / not migrated → {enabled:false, items:[], conflictsOpen:0}; no writes and no audit', (t) => {
  const { dir, store } = setup(t, { workspace: false })
  addAffect(store)
  addRelationship(store)
  const before = countTables(store)
  const auditBefore = store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n
  const off = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
  assert.deepEqual(off, { enabled: false, items: [], conflictsOpen: 0 })
  writeUiSettings(dir, { workspace: { enabled: true } })
  const on = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
  assert.equal(on.enabled, true)
  assert.ok(on.items.length > 0)
  assert.deepEqual(countTables(store), before, 'assembly writes no tables')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, auditBefore, 'assembly writes no audit')
})

test('limits: per-kind caps + total 12, expiry filter, opaque envelopes with no body text or bare ids', (t) => {
  const { dir, store } = setup(t, { workspace: true, hints: true })
  addAffect(store)
  addAffect(store, { id: 'aff-2', kind: 'frustration', intensity: 0.5, evidenceRefs: ['episode:e2'], createdAt: NOW - 2000 })
  addAffect(store, { id: 'aff-old', kind: 'warmth', intensity: 0.9, evidenceRefs: ['episode:e3'], createdAt: NOW - 999, expiresAt: NOW - 1 })
  addAffect(store, { id: 'aff-weak', kind: 'uncertain', intensity: 0.2, evidenceRefs: ['episode:e3'], createdAt: NOW - 999 })
  addRelationship(store)
  addSelfCandidate(store)
  addQualifyingHabit(store)
  for (let i = 0; i < 7; i += 1) addAffect(store, { id: `aff-many-${i}`, kind: 'warmth', intensity: 0.7, evidenceRefs: [`episode:e1`], createdAt: NOW - 3000 - i })
  for (let i = 0; i < 5; i += 1) addRelationship(store, { id: `rel-many-${i}`, evidence: [['episode:e1', 'support'], ['episode:e2', 'oppose']] })
  const result = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
  assert.equal(result.enabled, true)
  const byKind = (kind) => result.items.filter((item) => item.kind === kind)
  assert.ok(byKind('observation').length <= 4 && byKind('observation').length > 0)
  assert.ok(byKind('impression').length <= 3 && byKind('impression').length > 0)
  assert.ok(byKind('candidate').length <= 3 && byKind('candidate').length >= 1)
  assert.equal(byKind('hint').length, 1, 'hint ≤ 1')
  assert.ok(result.items.length <= WORKSPACE_LIMITS.maxItems)
  assert.equal(result.items.some((item) => item.expiresAt !== null && item.expiresAt <= NOW), false, 'expired items filtered')
  assert.equal(result.items.some((item) => item.label.includes('偏暖') && item.observedAt === NOW - 999 && item.expiresAt === NOW - 1), false)
  // Envelope shape and redaction.
  const raw = JSON.stringify(result)
  for (const secret of ['RAW_EPISODE_TEXT_SECRET', 'SECRET_CAUSE_SUMMARY_TEXT', 'SECRET_RELATIONSHIP_SUMMARY', 'SECRET_SELF_STATE_TEXT', 'aff-1', 'rel-1', 'habit-h1', 'e1']) {
    assert.equal(raw.includes(secret), false, `workspace leaked ${secret}`)
  }
  for (const item of result.items) {
    for (const key of ['id', 'kind', 'process', 'processVersion', 'label', 'evidenceCount', 'evidenceHandles', 'observedAt', 'sourceBadge', 'status']) {
      assert.ok(Object.hasOwn(item, key), `item missing ${key}`)
    }
    assert.ok(item.evidenceHandles.length <= 3)
    assert.equal(item.evidenceHandles.some((h) => h.includes('e1')), false)
  }
  assert.ok(result.trace && Array.isArray(result.trace.items))
  assert.equal(result.trace.items.length, result.items.length)
  assert.deepEqual(result.trace.items.map((item) => item.process), result.items.map((item) => item.process))
  assert.equal(result.trace.guardRead, 'ok')
})

test('guard hit drops the item; guard read failure → empty workspace with trace.guardRead=failed; deleted evidence drops', (t) => {
  {
    const { dir, store } = setup(t)
    addAffect(store)
    addRelationship(store)
    store.setGuard({ targetId: 'e1', policy: 'never_mention', confirmed: true })
    const result = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
    assert.equal(result.enabled, true)
    assert.equal(result.items.some((item) => item.kind === 'observation'), false, 'guarded evidence drops the observation')
    assert.equal(result.items.some((item) => item.kind === 'impression'), false, 'guarded evidence drops the impression')
  }
  {
    const { dir, store } = setup(t)
    addAffect(store)
    const broken = { db: store.db }
    const result = assembleWorkspace({ store: broken, root: dir, subjectId: 'default', now: NOW })
    assert.equal(result.enabled, true)
    assert.deepEqual(result.items, [])
    assert.equal(result.trace.guardRead, 'failed')
  }
  {
    const { dir, store } = setup(t)
    addAffect(store)
    store.db.prepare('UPDATE episodes SET deleted = 1 WHERE id = ?').run('e1')
    const result = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
    assert.equal(result.items.some((item) => item.kind === 'observation'), false, 'deleted evidence drops the item')
  }
})

test('hints only in workspace: hints ∧ workspace switch, default off, on→off next assembly 0, rows kept', (t) => {
  const { dir, store } = setup(t, { workspace: true, hints: false })
  addQualifyingHabit(store)
  let result = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
  assert.equal(result.items.some((item) => item.kind === 'hint'), false, 'hints switch off → 0 hints')
  assert.ok(selectHabitHint({ store, root: dir, subjectId: 'default', now: NOW }), 'data stays readable')
  writeUiSettings(dir, { hints: { enabled: true, noticeSeenAt: NOW } })
  result = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
  const hints = result.items.filter((item) => item.kind === 'hint')
  assert.equal(hints.length, 1)
  assert.equal(hints[0].process, 'habit')
  assert.ok(hints[0].sourceBadge.startsWith('来源：习惯记录'))
  assert.ok(hints[0].label.includes('倾向提示'))
  writeUiSettings(dir, { hints: { enabled: false, noticeSeenAt: NOW } })
  result = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
  assert.equal(result.items.some((item) => item.kind === 'hint'), false, 'off → next assembly 0 hints')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM habit_patterns').get().n, 1, 'habit rows stay readable')
})

test('conflict tickets: in-flight dedupe, resolved 14-day suppression, reopen after 14d, digest change reopens, audit only on insert', (t) => {
  const { dir, store } = setup(t)
  addRelationship(store)
  const runMeta = (now, bucket) => {
    store.appendEpisode({ id: `trace-ep-${bucket}`, subjectId: 'default', sessionId: 's1', turnId: `turn-${bucket}`, kind: 'message', role: 'user', content: '新输入', createdAt: now - 10 })
    store.addRecallTrace({ id: `trace-${bucket}`, sessionId: 's1', turnId: `turn-${bucket}`, injectedIds: ['m1'], createdAt: now - 5 })
    return runProcess({
      store, root: dir, env: {}, clock: () => now, subjectId: 'default',
      process: 'metacognition', trigger: 'timer', bucket, handler: metacognitionHandler, lease: fakeLease(),
    })
  }
  const tickets = () => store.db.prepare("SELECT * FROM open_decisions WHERE provenance = 'process:workspace' ORDER BY rowid").all()
  const opened = () => store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'process_conflict_opened'").get().n

  const first = runMeta(NOW, 'c1')
  assert.equal(first.status, 'succeeded')
  let rows = tickets()
  assert.equal(rows.length, 1)
  assert.equal(opened(), 1)
  const ticket = rows[0]
  assert.equal(ticket.status, 'open')
  assert.equal(ticket.provenance, 'process:workspace')
  assert.deepEqual(JSON.parse(ticket.wait_condition_json), { type: 'manual_review' })
  assert.equal(ticket.expires_at, NOW + 14 * DAY)
  assert.equal(ticket.id.startsWith('wsconflict:'), true)
  assert.equal(ticket.id.includes('rel-1'), false, 'ticket id is hashed, no raw id')
  const options = JSON.parse(ticket.options_json)
  assert.equal(options.length, 2)
  assert.deepEqual(options.map((side) => side.side), ['a', 'b'])
  assert.equal(JSON.stringify(options).includes('rel-1'), false)
  assert.equal(JSON.stringify(options).includes('e1'), false)

  // Same conflict, new input → still exactly one ticket, no extra audit.
  const second = runMeta(NOW + 60_000, 'c2')
  assert.equal(second.status, 'succeeded')
  assert.equal(tickets().length, 1, 'in-flight dedupe')
  assert.equal(opened(), 1)

  // manual_review evaluate: still open/unavailable, no follow-up actions.
  const core = new LifeCore(store, null, { now: () => NOW + 120_000 })
  const evaluated = core.evaluateOpenDecisions('default', { cue: '', at: NOW + 120_000 })
  assert.equal(evaluated.length, 1)
  assert.equal(evaluated[0].conditionStatus, 'unavailable')
  assert.equal(tickets()[0].status, 'open')

  // Owner resolves → a fresh recurrence within 14 days is suppressed.
  store.updateOpenDecision(ticket.id, { status: 'resolved', context: JSON.stringify({ choice: 'keep_both', actor: 'owner' }) })
  store.db.prepare('UPDATE open_decisions SET updated_at = ? WHERE id = ?').run(NOW + 120_000, ticket.id)
  runMeta(NOW + 180_000, 'c3')
  assert.equal(tickets().length, 1, 'resolved within 14 days suppresses reopening')
  assert.equal(opened(), 1)

  // After 14 days it reopens as a new generation and audits once.
  const later = NOW + 16 * DAY
  runMeta(later, 'c4')
  rows = tickets()
  assert.equal(rows.length, 2, 'reopened after 14 days')
  assert.ok(rows.some((row) => row.id.startsWith(`${ticket.id}:g`)))
  assert.equal(opened(), 2)

  // A changed claims digest opens a new base id (new ticket) + audit.
  store.db.prepare("UPDATE relationship_evidence SET polarity = 'support' WHERE relationship_id = 'rel-1' AND polarity = 'oppose'").run()
  runMeta(later + 60_000, 'c5')
  rows = tickets()
  assert.equal(rows.length, 3, 'digest change reopens')
  assert.equal(opened(), 3)
})

test('INSERT OR IGNORE changes===0 writes no audit and does not throw (race-safe dedupe)', (t) => {
  const { dir, store } = setup(t)
  addRelationship(store)
  const ops = buildConflictOps({ store, subjectId: 'default', signals: {}, now: NOW })
  assert.equal(ops.length, 1)
  const before = store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'process_conflict_opened'").get().n
  const realPrepare = store.db.prepare.bind(store.db)
  const wrapped = {
    db: {
      prepare(sql) {
        if (sql.includes('INSERT OR IGNORE INTO open_decisions')) {
          return { run: () => ({ changes: 0 }) }
        }
        return realPrepare(sql)
      },
    },
    recordAudit: (...args) => store.recordAudit(...args),
  }
  const result = applyOpenConflict({ store: wrapped, subjectId: 'default', op: ops[0], now: NOW })
  assert.equal(result.inserted, false)
  void dir
  // No insert happened through the wrapper, so audit count is unchanged.
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'process_conflict_opened'").get().n, before)
})

async function withServer(t, fn) {
  const { dir, store } = setup(t)
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: TOKEN,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => { await new Promise((resolve) => server.close(() => resolve())) })
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  return fn({ store, call, dir })
}

test('GET /api/extras hides process tickets; POST /api/decision/status four-way choice validation + resolve audit; non-process decisions unchanged', async (t) => {
  await withServer(t, async ({ store, call, dir }) => {
    addRelationship(store)
    store.addOpenDecision({
      id: 'plain-decision', subjectId: 'default', question: '普通未决事项', status: 'open',
      provenance: 'proactive',
    })
    const run = runProcess({
      store, root: dir, env: {}, clock: () => NOW, subjectId: 'default',
      process: 'metacognition', trigger: 'timer', bucket: 'ws-http', handler: metacognitionHandler, lease: fakeLease(),
    })
    void run
    const ticket = store.db.prepare("SELECT * FROM open_decisions WHERE provenance = 'process:workspace'").get()
    assert.ok(ticket)

    const extras = await call('/api/extras')
    assert.equal(extras.status, 200)
    assert.equal(extras.json.decisions.some((d) => d.provenance === 'process:workspace'), false, 'process tickets filtered from extras')
    assert.equal(extras.json.decisions.some((d) => d.id === 'plain-decision'), true, 'ordinary decisions stay visible')

    const missing = await call('/api/decision/status', { method: 'POST', body: { id: ticket.id, status: 'resolved' } })
    assert.equal(missing.status, 400)
    assert.equal(missing.json.code, 'CONFLICT_CHOICE_INVALID')
    const bad = await call('/api/decision/status', { method: 'POST', body: { id: ticket.id, status: 'resolved', choice: 'adopt_c' } })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.code, 'CONFLICT_CHOICE_INVALID')
    const badStatus = await call('/api/decision/status', { method: 'POST', body: { id: ticket.id, status: 'open', choice: 'adopt_a' } })
    assert.equal(badStatus.status, 400)
    const still = store.db.prepare('SELECT * FROM open_decisions WHERE id = ?').get(ticket.id)
    assert.equal(still.status, 'open')

    for (const choice of CONFLICT_CHOICES) {
      // Re-open for each choice check only the first one resolves; later ones stay resolved (idempotent update).
      const ok = await call('/api/decision/status', { method: 'POST', body: { id: ticket.id, status: 'resolved', choice } })
      assert.equal(ok.status, 200, ok.text)
      const row = store.db.prepare('SELECT * FROM open_decisions WHERE id = ?').get(ticket.id)
      assert.equal(row.status, 'resolved')
      assert.deepEqual(JSON.parse(row.context), { choice, actor: 'owner' })
    }
    const resolvedAudit = store.db.prepare("SELECT * FROM audit_log WHERE event = 'process_conflict_resolved'").all()
    assert.ok(resolvedAudit.length >= 1)
    assert.equal(JSON.parse(resolvedAudit[0].payload_json).choice, 'adopt_a')
    assert.equal(JSON.parse(resolvedAudit[0].payload_json).conflictHandle, ticket.id)

    // Ordinary decisions do not need a choice and keep the old behavior.
    const plain = await call('/api/decision/status', { method: 'POST', body: { id: 'plain-decision', status: 'resolved', context: 'resolved from panel' } })
    assert.equal(plain.status, 200, plain.text)
    assert.equal(store.db.prepare('SELECT status FROM open_decisions WHERE id = ?').get('plain-decision').status, 'resolved')
  })
})

test('GET /api/workspace shape + four-table red line after a real process run and assembly', async (t) => {
  await withServer(t, async ({ store, call, dir }) => {
    addAffect(store)
    addRelationship(store)
    const before = countTables(store)
    const meta = runProcess({
      store, root: dir, env: {}, clock: () => NOW, subjectId: 'default',
      process: 'metacognition', trigger: 'timer', bucket: 'ws-shape', handler: metacognitionHandler, lease: fakeLease(),
    })
    assert.equal(meta.status, 'succeeded')
    const res = await call('/api/workspace')
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.enabled, true)
    assert.ok(Array.isArray(res.json.items))
    assert.ok(Number.isInteger(res.json.conflictsOpen))
    assert.ok(res.json.trace)
    const raw = JSON.stringify(res.json)
    assert.equal(raw.includes('SECRET_CAUSE_SUMMARY_TEXT'), false)
    assert.equal(raw.includes('SECRET_RELATIONSHIP_SUMMARY'), false)
    assert.equal(raw.includes('RAW_EPISODE_TEXT_SECRET'), false)
    assert.deepEqual(countTables(store), before, 'four canonical tables + traces/tags unchanged')
  })
})

test('no injection: context/recall/core never import the workspace; workspace content is absent from recall traces', () => {
  const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')
  for (const name of ['context.mjs', 'core.mjs', 'trust-gate.mjs', 'recall-guard.mjs']) {
    const source = read(name)
    assert.equal(source.includes('process-workspace'), false, `${name} must not import the workspace`)
    assert.equal(source.includes('assembleWorkspace'), false)
    assert.equal(source.includes('selectHabitHint'), false)
    assert.equal(source.includes('habit-hint'), false)
  }
})

test('3210 workspace card: switches, dependency note, conflict list with four choice buttons, click → /api/decision/status choice', async (t) => {
  const page = await servePage(t)
  assert.equal(page.html.includes('id="card-workspace"'), true)
  for (const id of ['workspaceEnabled', 'hintsEnabled', 'hintsDepNote', 'hintsNotice', 'workspaceStatus', 'workspaceItems', 'workspaceConflicts']) {
    assert.ok(page.html.includes(`id="${id}"`), `missing #${id}`)
  }
  const ticketId = 'wsconflict:abcdef123456'
  const conflictItem = {
    id: 'ws_conflict_1', kind: 'conflict', process: 'metacognition', processVersion: 'metacognition-v1',
    label: '有不同说法 · 关系证据极性 · 两说 a/b', evidenceCount: 2, evidenceHandles: [], strengthBand: null,
    observedAt: NOW, expiresAt: NOW + DAY, sourceBadge: '过程冲突票', status: 'open',
    conflict: { ticketHandle: ticketId, sides: [{ process: 'relationship', version: 'relationship-v1', claimHandle: 'claim_a' }, { process: 'relationship', version: 'relationship-v1', claimHandle: 'claim_b' }] },
  }
  const routes = {
    '/api/workspace': { ok: true, enabled: true, items: [conflictItem], conflictsOpen: 1, trace: { items: [], guardRead: 'ok', truncated: false } },
    '/api/settings': {
      ok: true, workspace: { enabled: true, source: 'ui-settings', corrupt: false },
      hints: { enabled: false, stored: false, noticeSeenAt: null, noticeSeen: false, source: 'default', corrupt: false },
      backgroundModel: { mode: 'follow-main', invalid: false }, context: {}, quietOrganize: {}, embed: {}, turnTail: {}, habits: {},
    },
    '/api/decision/status': { ok: true },
  }
  const h = makeHarness(page.html, routes)
  const exposed = (name) => vm.runInContext(name, h.context)
  exposed('refreshWorkspaceCard')()
  await settle()
  const conflictsBox = h.elementById('workspaceConflicts')
  const text = textOf(conflictsBox)
  for (const label of ['有不同说法', '采用 A', '采用 B', '两者都保留', '两者都驳回']) assert.ok(text.includes(label), `missing ${label}`)
  const buttons = []
  const collect = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.tagName === 'BUTTON') buttons.push(node)
    for (const child of node.children || []) collect(child)
  }
  collect(conflictsBox)
  assert.equal(buttons.length, 4)
  h.calls.length = 0
  buttons[0].click()
  await settle()
  const post = h.calls.find((call) => call.url === '/api/decision/status' && call.method === 'POST')
  assert.ok(post, 'clicking a choice posts to the existing decision endpoint')
  assert.deepEqual(post.body, { id: ticketId, status: 'resolved', choice: 'adopt_a' })

  // Hints dependency: workspace off disables the hints checkbox and shows the note.
  const h2 = makeHarness(page.html, {
    ...routes,
    '/api/settings': {
      ...routes['/api/settings'],
      workspace: { enabled: false, source: 'default', corrupt: false },
      hints: { enabled: false, stored: false, noticeSeenAt: null, noticeSeen: false, source: 'default', corrupt: false },
    },
  })
  await settle()
  await vm.runInContext('refreshSettings()', h2.context)
  await settle()
  assert.equal(h2.elementById('hintsEnabled').disabled, true)
  assert.equal(h2.elementById('hintsDepNote').hidden, false)

  // Hints 409: the page shows the disclosure notice and unchecks the box.
  const h3 = makeHarness(page.html, {
    ...routes,
    '/api/settings/hints': { __httpStatus: 409, body: { ok: false, code: 'HINTS_NOTICE_REQUIRED' } },
  })
  await settle()
  h3.elementById('hintsEnabled').checked = true
  await vm.runInContext("saveHintsSwitch(true)", h3.context)
  await settle()
  assert.equal(h3.elementById('hintsNotice').hidden, false)
  assert.equal(h3.elementById('hintsEnabled').checked, false)
})

test('guard hides conflict tickets (guarded relationship object or evidence); conflictsOpen follows; revoke restores', (t) => {
  const { dir, store } = setup(t)
  addRelationship(store)
  const runMeta = () => runProcess({
    store, root: dir, env: {}, clock: () => NOW, subjectId: 'default',
    process: 'metacognition', trigger: 'timer', bucket: 'ws-guard', handler: metacognitionHandler, lease: fakeLease(),
  })
  assert.equal(runMeta().status, 'succeeded')
  const tickets = () => store.db.prepare("SELECT * FROM open_decisions WHERE provenance = 'process:workspace' ORDER BY rowid").all()
  assert.equal(tickets().length, 1)
  const auditCount = () => store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n
  const assembly = () => assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })

  let result = assembly()
  assert.equal(result.items.filter((item) => item.kind === 'conflict').length, 1, 'baseline: ticket visible')
  assert.equal(result.conflictsOpen, 1)

  // 1) Guard the relationship object itself (opaque handle match, any target kind).
  const guard = store.setGuard({ targetKind: 'entity', targetId: 'rel-1', policy: 'never_mention', confirmed: true, now: NOW })
  const auditBefore = auditCount()
  result = assembly()
  assert.equal(result.items.some((item) => item.kind === 'conflict'), false, 'guarded relationship hides the ticket')
  assert.equal(result.conflictsOpen, 0, 'hidden ticket is not counted as open')
  assert.equal(tickets().length, 1, 'ticket row kept (assembly only hides, never deletes)')
  assert.equal(auditCount(), auditBefore, 'hiding writes no audit / no state')

  // 2) Revoke → fresh guard read restores the ticket on the next assembly.
  store.revokeGuard(guard.id, { subjectId: 'default', now: NOW })
  result = assembly()
  assert.equal(result.items.filter((item) => item.kind === 'conflict').length, 1, 'guard revoked → visible again')
  assert.equal(result.conflictsOpen, 1)

  // 3) Guard one evidence episode → the whole ticket is hidden.
  store.setGuard({ targetKind: 'episode', targetId: 'e2', policy: 'never_mention', confirmed: true, now: NOW })
  result = assembly()
  assert.equal(result.items.some((item) => item.kind === 'conflict'), false, 'guarded evidence hides the ticket')
  assert.equal(result.conflictsOpen, 0)
})
