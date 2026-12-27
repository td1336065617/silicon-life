/**
 * Phase 3 general hardening: panel visualisation (memories / timeline /
 * expressions), delete-receipt three columns, disclosure card additions and
 * C-07 主体表达≠用户授权. Covers the server read endpoints (temp DB fixtures
 * only; the real ~/.dsh/life database is never touched) and static source
 * assertions over the DSH panel client.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { ensureConsolidationSchema } from './consolidation-conflicts.mjs'

const UI_TOKEN = 'ui-panel-viz-test-token-2026'

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), `life-${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const DAY = '2026-12-20'
const E1 = 'episode:default:1'
const E2 = 'episode:default:2'
const E3 = 'episode:default:3'
const D1 = `diary:default:${DAY}`
const D2 = 'diary:default:2026-12-19'
const R1 = `reflection:default:${DAY}`

function seed(store) {
  store.addSubject('default', 'test-default')
  store.ensureLifecycle('default')
  const now = Date.now()

  // Episodes: e1 owner-corrected (external revision), e2 internally revised,
  // e3 has no source_id and no correction.
  store.appendEpisode({ id: E1, subjectId: 'default', role: 'user', kind: 'message', content: '我现在养了一只猫', sourceId: 'src:e1', createdAt: now - 5000 })
  store.appendEpisode({ id: E2, subjectId: 'default', role: 'assistant', kind: 'message', content: '记得用户说过…', sourceId: 'src:e2', createdAt: now - 4000 })
  store.appendEpisode({ id: E3, subjectId: 'default', role: 'user', kind: 'message', content: '没有来源的记忆', createdAt: now - 3000 })
  store.correctEpisode(E1, '我现在养了一只狗', { reason: '用户纠正：不是猫', correctedBy: 'owner' })
  store.correctEpisode(E2, '记得用户说过…（内部修订）', { reason: '模型自纠', correctedBy: 'worker' })

  // Diary: d1 has source refs and is cited by the reflection; d2 is quarantined
  // through the audit_log mark only (the diary row itself is untouched).
  store.addDiary({ id: D1, subjectId: 'default', day: DAY, text: '今天的日记', sourceRefs: [E1, 'episode:default:2'], createdAt: now - 2000 })
  store.addDiary({ id: D2, subjectId: 'default', day: '2026-12-19', text: '旧日记（无来源）', sourceRefs: [], createdAt: now - 9000 })
  store.recordAudit('default', 'legacy_diary_quarantined', { diaryId: D2, reason: 'legacy_no_provenance' })

  // Reflection + its audit row carrying the evidence lineage.
  store.addReflection({ id: R1, subjectId: 'default', day: DAY, text: '今天知道用户养了狗。', beforeState: '', afterState: '', createdAt: now - 1000 })
  store.recordAudit('default', 'reflection', { day: DAY, reflectionId: R1, stateChanged: false, evidence: [E1, D1], rejected: [] })

  // Unresolved consolidation conflict on e1 → uncertain flag.
  ensureConsolidationSchema(store)
  store.db.prepare(`INSERT INTO consolidation_conflicts
    (id, subject_id, status, reason, conflict_key, member_ids_json, winner_id, loser_ids_json,
     source_refs_json, evidence_json, resolved_by, resolution_note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'conflict:default:e1', 'default', 'unresolved', 'ambiguous_content', null,
    JSON.stringify([E1]), null, '[]', '[]', '{}', null, null, now - 500, now - 500)
  return { now }
}

async function boot(t) {
  const dir = tempDir(t, 'ui-panel-viz')
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  const { now } = seed(store)
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))

  // C-07/C-08 governance records live in the dedicated ledger that
  // createLifeUiServer attached to the store.
  const expression = store.createSubjectExpression({
    subjectId: 'default', action: 'delete', subjectExpression: 'expressed_no',
    promptRef: 'prompt:delete:1', requestedBy: 'channel', requestedAt: now - 800,
    respondedAt: now - 700, channel: 'dsh-chat', scope: { target: 'episodes' }, targets: [E1],
  })
  const authorization = store.createOwnerAuthorization({
    subjectId: 'default', action: 'delete', grantedBy: 'owner',
    decisionCode: 'owner_request', decisionNote: 'user asked to delete', expiresAt: now + 3_600_000,
    grantorSessionRef: 'session:1', grantorEpoch: 1,
    scope: { action: 'delete' }, targets: [E1],
  })

  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, opts = {}) => {
    const headers = { 'content-type': 'application/json', origin: opts.origin ?? base }
    if (opts.token !== null) headers['x-life-ui-token'] = opts.token ?? UI_TOKEN
    const res = await fetch(`${base}${path}`, { method: 'GET', headers })
    const text = await res.text()
    let body = text
    try { body = JSON.parse(text) } catch {}
    return { status: res.status, headers: res.headers, body, text }
  }
  return { dir, dbPath, store, server, port, base, call, expression, authorization }
}

test('GET /api/memories returns corrections (old/new/source/reason/time), quarantine and uncertainty', async (t) => {
  const { store, call } = await boot(t)
  const res = await call('/api/memories?limit=10')
  assert.equal(res.status, 200)
  const body = res.body
  assert.equal(body.subject, 'default')
  assert.equal(body.total, 3)
  assert.equal(body.items.length, 3)

  const e1 = body.items.find((item) => item.id === E1)
  assert.ok(e1, 'e1 must be listed')
  assert.equal(e1.content, '我现在养了一只狗')
  assert.equal(e1.source, 'src:e1')
  assert.equal(e1.corrections.length, 1)
  const c1 = e1.corrections[0]
  assert.equal(c1.oldContent, '我现在养了一只猫', 'the old assertion is preserved')
  assert.equal(c1.newContent, '我现在养了一只狗')
  assert.equal(c1.source, 'external', 'an owner correction is an external revision (FR-09)')
  assert.equal(c1.correctedBy, 'owner')
  assert.equal(c1.reason, '用户纠正：不是猫')
  assert.equal(typeof c1.createdAt, 'number')
  assert.equal(e1.corrected, true)
  assert.equal(e1.uncertain, true, 'an unresolved conflict marks the memory uncertain')
  assert.equal(e1.conflicts.length, 1)
  assert.equal(e1.conflicts[0].id, 'conflict:default:e1')
  assert.equal(e1.conflicts[0].status, 'unresolved')
  assert.equal(e1.conflicts[0].reason, 'ambiguous_content')

  const e2 = body.items.find((item) => item.id === E2)
  assert.equal(e2.corrections.length, 1)
  assert.equal(e2.corrections[0].source, 'internal', 'a worker/model revision is internal')
  assert.equal(e2.uncertain, false)

  const e3 = body.items.find((item) => item.id === E3)
  assert.equal(e3.source_id, null)
  assert.equal(e3.source, null)
  assert.deepEqual(e3.corrections, [])
  assert.equal(e3.corrected, false)

  // Quarantine ids come from audit_log legacy_diary_quarantined marks only.
  assert.equal(body.quarantine.event, 'legacy_diary_quarantined')
  assert.deepEqual(body.quarantine.diaryIds, [D2])
  assert.equal(body.quarantine.count, 1)
  assert.deepEqual(body.uncertainty, { source: 'consolidation_conflicts', available: true })

  // limit and subject are honoured.
  const limited = await call('/api/memories?limit=1')
  assert.equal(limited.status, 200)
  assert.equal(limited.body.items.length, 1)
  const other = await call('/api/memories?subject=other-subject')
  assert.equal(other.status, 200)
  assert.equal(other.body.total, 0)
  assert.deepEqual(other.body.items, [])

  // Read-only: no audit row and no correction row was appended by the reads.
  const auditBefore = store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n
  const correctionsBefore = store.db.prepare('SELECT COUNT(*) AS n FROM episode_corrections').get().n
  await call('/api/memories')
  await call('/api/timeline')
  await call('/api/expressions')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, auditBefore)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episode_corrections').get().n, correctionsBefore)
})

test('GET /api/timeline returns diary source refs, quarantine flag, reflection evidence and quarantine ids', async (t) => {
  const { call } = await boot(t)
  const res = await call('/api/timeline?limit=10')
  assert.equal(res.status, 200)
  const body = res.body
  assert.equal(body.subject, 'default')

  const d1 = body.diary.find((row) => row.id === D1)
  assert.ok(d1)
  assert.deepEqual(d1.sourceRefs, [E1, 'episode:default:2'])
  assert.equal(d1.hasSource, true)
  assert.equal(d1.quarantined, false)
  assert.deepEqual(d1.referencedByReflections, [R1])

  const d2 = body.diary.find((row) => row.id === D2)
  assert.equal(d2.quarantined, true, 'audit_log quarantine mark must show on the diary')
  assert.equal(d2.hasSource, false)
  assert.deepEqual(d2.sourceRefs, [])

  const r1 = body.reflections.find((row) => row.id === R1)
  assert.ok(r1)
  assert.deepEqual(r1.evidenceRefs, [E1, D1])
  assert.equal(r1.evidenceSource, 'audit_log:reflection')
  assert.deepEqual(r1.evidence, [{ ref: E1, kind: 'episode' }, { ref: D1, kind: 'diary' }])

  assert.equal(body.quarantine.event, 'legacy_diary_quarantined')
  assert.deepEqual(body.quarantine.diaryIds, [D2])
  assert.equal(body.reflectionEvidence.available, true)
  assert.equal(body.reflectionEvidence.source, 'audit_log:reflection')
  assert.ok(Array.isArray(body.selfStates))

  // A reflection with no audit evidence reports "unavailable" instead of inventing refs.
  const { store, call: call2 } = await boot(t)
  store.addReflection({ id: 'reflection:default:2026-12-18', subjectId: 'default', day: '2026-12-18', text: '无审计证据的旧反思' })
  const legacy = await call2('/api/timeline?limit=10')
  const oldReflection = legacy.body.reflections.find((row) => row.id === 'reflection:default:2026-12-18')
  assert.equal(oldReflection.evidenceSource, 'unavailable')
  assert.deepEqual(oldReflection.evidenceRefs, [])
})

test('GET /api/expressions separates subject expressions from owner authorizations (C-07)', async (t) => {
  const { call, expression, authorization } = await boot(t)
  const res = await call('/api/expressions?limit=10')
  assert.equal(res.status, 200)
  const body = res.body
  assert.equal(body.subject, 'default')
  assert.equal(body.distinct.expressionsAreNotAuthorizations, true)
  assert.match(body.note, /主体表达.*不等于.*用户授权/)
  assert.match(body.note, /owner/)
  assert.deepEqual(body.counts, { expressions: 1, authorizations: 1 })

  assert.equal(body.expressions.length, 1)
  const expr = body.expressions[0]
  assert.equal(expr.type, 'expression')
  assert.equal(expr.isAuthorization, false)
  assert.equal(expr.id, expression.id)
  assert.equal(expr.action, 'delete')
  assert.deepEqual(expr.scope, { target: 'episodes' })
  assert.deepEqual(expr.targets, [E1])
  assert.equal(expr.subjectExpression, 'expressed_no')
  assert.equal(expr.status, 'active')
  assert.equal(typeof expr.requestedAt, 'number')

  assert.equal(body.authorizations.length, 1)
  const auth = body.authorizations[0]
  assert.equal(auth.type, 'authorization')
  assert.equal(auth.isAuthorization, true)
  assert.equal(auth.id, authorization.authorizationId)
  assert.equal(auth.action, 'delete')
  assert.deepEqual(auth.scope, { action: 'delete' })
  assert.deepEqual(auth.targets, [E1])
  assert.equal(auth.decisionCode, 'owner_request')
  assert.equal(auth.grantorSessionRef, 'session:1')
  assert.equal(auth.grantorEpoch, 1)
  assert.equal(auth.status, 'active')

  // An expression alone never appears as an authorization and vice versa.
  assert.equal(body.expressions.some((x) => x.type === 'authorization'), false)
  assert.equal(body.authorizations.some((x) => x.type === 'expression'), false)
  const limited = await call('/api/expressions?limit=1')
  assert.equal(limited.body.expressions.length, 1)
  assert.equal(limited.body.authorizations.length, 1)
})

test('the new panel reads and the maintenance page are token-gated and read-only', async (t) => {
  const { port, call } = await boot(t)
  for (const path of ['/api/memories', '/api/timeline', '/api/expressions']) {
    const noToken = await call(path, { token: null })
    assert.equal(noToken.status, 401, `${path} must require the capability token`)
    assert.equal(noToken.body.code, 'UI_TOKEN_REQUIRED')
    const wrong = await call(path, { token: 'wrong-token-value-123456' })
    assert.equal(wrong.status, 403)
    assert.equal(wrong.body.code, 'UI_TOKEN_INVALID')
  }

  const page = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `127.0.0.1:${port}` } })
  assert.equal(page.status, 200)
  const html = await page.text()
  for (const anchor of ['loadMemories()', 'loadTimeline()', 'loadExpressions()', '/api/memories?limit=20', '/api/timeline?limit=20', '/api/expressions?limit=20', 'vizOut', '原：', '外部修订', '已隔离', '无来源', '主体表达', '用户授权']) {
    assert.ok(html.includes(anchor), `maintenance page must include ${anchor}`)
  }
  // The embedded script must be valid JS (catches template-literal escaping bugs).
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'))
  assert.doesNotThrow(() => new Function(script), 'embedded maintenance page script must compile')
})

/* ------------------------- client.js (DSH panel) static ------------------------- */

const CLIENT_SOURCE = readFileSync(new URL('../dsh-life-bundle/client.js', import.meta.url), 'utf8')

/** Embedded life dictionary of the DSH panel (FR-50 batch 2: copy lives there). */
function clientZh() {
  const marker = 'const LIFE_MESSAGES = '
  const start = CLIENT_SOURCE.indexOf(marker)
  const end = CLIENT_SOURCE.indexOf(';\n    // Bound by apply', start)
  assert.ok(start >= 0 && end > start, 'client.js must embed LIFE_MESSAGES')
  return vm.runInNewContext('(' + CLIENT_SOURCE.slice(start + marker.length, end) + ')', {}).zh
}

/** The zh copy exists in the dictionary AND is rendered through its tr() key. */
function usesCopy(zh) {
  const dict = clientZh()
  const key = Object.keys(dict).find((k) => dict[k] === zh)
  assert.ok(key, 'client.js life dictionary must carry the zh copy: ' + zh)
  assert.ok(CLIENT_SOURCE.includes("tr('" + key + "')"), `client.js must render ${zh} through tr('${key}')`)
  return key
}

test('client.js calls the new read endpoints and renders corrections, badges, evidence and C-07', () => {
  // Every new feed is requested through api(token, ...) with the token header.
  assert.match(CLIENT_SOURCE, /\/api\/expressions\?limit=50/)
  assert.match(CLIENT_SOURCE, /\/api\/timeline\?limit=50/)
  // Memories are paginated (20 per page, load more via offset; q for search).
  assert.match(CLIENT_SOURCE, /\/api\/memories\?limit=20&offset=/)
  assert.match(CLIENT_SOURCE, /&q=' \+ encodeURIComponent\(query\)/)

  // Memory corrections: old → new, external/internal label, reason.
  assert.match(CLIENT_SOURCE, /tr\('correction\.old'\) \+ c\.oldContent \+ tr\('correction\.now'\) \+ c\.newContent/)
  assert.match(CLIENT_SOURCE, /c\.source === 'external' \? tr\('ui\.002'\) : tr\('ui\.003'\)/)
  assert.match(CLIENT_SOURCE, /tr\('correction\.reason'\) \+ c\.reason/)
  for (const copy of ['原：', ' → 现：', '外部修订', '内部修订', '，理由：']) usesCopy(copy)
  assert.match(CLIENT_SOURCE, /item\.corrections/)
  assert.match(CLIENT_SOURCE, /item\.conflicts/)
  assert.match(CLIENT_SOURCE, /item\.uncertain/)

  // Badges: quarantined / no source / uncertain.
  for (const copy of ['已隔离', '无来源', '不确定（存在未解决冲突）']) usesCopy(copy)

  // Timeline: source refs, quarantine, reflection evidence.
  assert.match(CLIENT_SOURCE, /x\.sourceRefs/)
  assert.match(CLIENT_SOURCE, /x\.quarantined/)
  assert.match(CLIENT_SOURCE, /x\.referencedByReflections/)
  assert.match(CLIENT_SOURCE, /x\.evidenceRefs/)
  usesCopy('无证据记录')

  // Refresh affordances on memories / timeline / more.
  usesCopy('刷新时间线')
  usesCopy('刷新主体表达/授权')
  assert.match(CLIENT_SOURCE, /onClick: \(\) => load\('memories'\), style: btn \}, tr\('common\.refresh'\)\)/)

  // C-07: subject expression vs owner authorization is spelled out (full copy in the dictionary).
  usesCopy('主体表达≠用户授权：主体表达只记录主体自己的意愿（expressed_yes / expressed_no / undecided / unreachable / not_requested / skipped_by_owner），不是同意或授权；用户授权只能由 owner 显式授予并绑定执行 session/epoch 与 scope/targets。')
  assert.match(CLIENT_SOURCE, /x\.subjectExpression/)
  assert.match(CLIENT_SOURCE, /x\.grantorSessionRef/)
  assert.match(CLIENT_SOURCE, /x\.decisionCode/)
})

test('client.js renders the delete receipt as three readable columns instead of bare JSON', () => {
  assert.match(CLIENT_SOURCE, /function deleteReceiptView\(raw\)/)
  assert.match(CLIENT_SOURCE, /本地已删（removed）/)
  assert.match(CLIENT_SOURCE, /物理清理状态（physical_cleanup）/)
  assert.match(CLIENT_SOURCE, /不可控副本（uncontrolled \/ notControlled）/)
  assert.match(CLIENT_SOURCE, /'删除回执（三栏）'/)
  // WAL/SHM verification and the not_controlled contract wording.
  assert.match(CLIENT_SOURCE, /WAL 缺失=/)
  assert.match(CLIENT_SOURCE, /SHM 缺失=/)
  assert.match(CLIENT_SOURCE, /不宣称已彻底删除/)
  assert.match(CLIENT_SOURCE, /failure\.receipt/)
  // The delete success path must not fall back to a single bare JSON message.
  const deleteBranch = CLIENT_SOURCE.slice(
    CLIENT_SOURCE.indexOf("if (apiPath === '/api/delete-inventory')"),
    CLIENT_SOURCE.indexOf('} else {', CLIENT_SOURCE.indexOf("if (apiPath === '/api/delete-inventory')")),
  )
  assert.ok(deleteBranch.includes('setDeleteReceipt'))
  assert.equal(deleteBranch.includes('JSON.stringify(result)'), false)
})

test('client.js disclosure card states supplier retention/training unknown and the legacy bootstrap gap', () => {
  assert.match(CLIENT_SOURCE, /供应商留存\/训练条款：unknown/)
  assert.match(CLIENT_SOURCE, /数据留存与训练条款尚未确认，一律按未知处理/)
  assert.match(CLIENT_SOURCE, /不要假设发出去的内容会被删除/)
  assert.match(CLIENT_SOURCE, /legacy bootstrap gap/)
  assert.match(CLIENT_SOURCE, /旧数据没有完整的来源链与 seed 备份/)
  assert.match(CLIENT_SOURCE, /不为旧记录伪造来源/)
  // Wording stays aligned with capture.js FIRST_DAY_DISCLOSURE (read-only check).
  const captureSource = readFileSync(new URL('../dsh-life-bundle/capture.js', import.meta.url), 'utf8')
  assert.match(captureSource, /FIRST_DAY_DISCLOSURE/)
  assert.match(CLIENT_SOURCE, /FIRST_DAY_DISCLOSURE/)
  assert.match(CLIENT_SOURCE, /not_controlled/)
})
