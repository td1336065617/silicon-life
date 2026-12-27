/**
 * v1.0 three-way audit fix B (UX / 文案 / UI) — behaviour tests for the 3210
 * maintenance page and its entry-detail API. All assertions here are
 * user-visible: what the page renders, what the buttons send, and that raw
 * internal words / error details never leak.
 *
 * Covers: guard two-step confirmation + 「不删原文」 (FR-45), blame-free tag
 * values (state/time_band) and internal-name cleanup (entity type, relation
 * kind, evidence, surface, conflict table, import schema/add/update/guard),
 * 「为什么想起」 only from a real trace hit (FR-43), detail re-render dedupe,
 * private-vs-never_mention badge, quiet-organize disclosure, 500/network
 * errors returning fixed Chinese copy, and the entry-detail context.hit field.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { writeUiSettings } from './observability.mjs'
import { ensureRecallTraceSchema } from './recall-trace.mjs'
import {
  servePage, makeHarness, textOf, visibleTextOf, findAll, findOne, settle,
} from './ui-dom-harness.mjs'

function addEntry(store, id) {
  // A direct entry needs one episode evidence ref + one candidate ref.
  try { store.appendEpisode({ id: `ep-${id}`, subjectId: 'default', role: 'user', content: '来源片段' }) } catch {}
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content: `记忆 ${id}`, status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: `ep-${id}` }, { type: 'candidate', id: `cand-${id}` }]),
    created_at: 1000, updated_at: 2000,
  })
}

function traceFor({ id, entryId, stage = 'selected', contextScore = 0.3, dims = ['topic'], applied = true }) {
  const candidate = {
    id: entryId, source_kind: 'memory_entry', contextScore,
    dims: dims.map((dim) => ({ dim, match: 1, weight: 0.3, contribution: 0.3 })),
  }
  return {
    id, traceVersion: 5, createdAt: 5000,
    context: {
      version: 'context-v1', applied, reason: applied ? null : 'no_tags', score: 0.3,
      query: { topic: ['部署'], entity: [], scene: null, state: null, time_band: null },
      dims: [{ dim: 'topic', match: 1, weight: 0.3, contribution: 0.3 }],
    },
    checked: [candidate],
    selected: stage === 'selected' ? [candidate] : [],
    injected: stage === 'injected' ? [candidate] : [],
  }
}

function insertTrace(store, trace, createdAt) {
  store.db.prepare(
    "INSERT INTO recall_traces (id, session_id, turn_id, cue_json, candidate_ids_json, selected_ids_json, injected_ids_json, reason, budget, latency_ms, created_at, trace_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(trace.id, 'sess-1', '1', '[]', '[]', '[]', '[]', 'ok', 3, 10, createdAt, JSON.stringify(trace))
}

/* ---------------------- real HTTP: context.hit field ---------------------- */

test('entry detail context.hit is derived from a real trace hit only (selected/injected + contextScore + dims + switch on)', async (t) => {
  const { store, dir, call } = await servePage(t)
  ensureRecallTraceSchema(store)
  for (const id of ['entry-1', 'entry-2', 'entry-3', 'entry-4']) addEntry(store, id)
  insertTrace(store, traceFor({ id: 'recall:hit', entryId: 'entry-1', stage: 'selected' }), 5000)
  insertTrace(store, traceFor({ id: 'recall:checked', entryId: 'entry-2', stage: 'checked' }), 5001)
  insertTrace(store, traceFor({ id: 'recall:nodims', entryId: 'entry-3', stage: 'selected', dims: [] }), 5002)
  insertTrace(store, traceFor({ id: 'recall:injected', entryId: 'entry-4', stage: 'injected' }), 5003)

  const hit = await call('/api/memory-entries/entry-1')
  assert.equal(hit.status, 200, JSON.stringify(hit.json))
  assert.equal(hit.json.context.enabled, true)
  assert.ok(hit.json.context.hit, 'a selected candidate with contextScore + dims counts as a hit')
  assert.deepEqual(hit.json.context.hit.dims, [{ dim: 'topic' }])
  assert.equal(hit.json.context.hit.score, 0.3)

  const injected = await call('/api/memory-entries/entry-4')
  assert.ok(injected.json.context.hit, 'an injected candidate counts as a hit too')

  const checkedOnly = await call('/api/memory-entries/entry-2')
  assert.equal(checkedOnly.json.context.hit, null, 'merely being checked is not a hit')
  const noDims = await call('/api/memory-entries/entry-3')
  assert.equal(noDims.json.context.hit, null, 'no matching dims means no explanation')

  // Switch off: no hit and enabled=false (the UI would hide it either way).
  writeUiSettings(dir, { context: { enabled: false } })
  const off = await call('/api/memory-entries/entry-1')
  assert.equal(off.json.context.enabled, false)
  assert.equal(off.json.context.hit, null, 'context switch off => no explanation')

  // An entry with no trace at all has no hit.
  const noTrace = await call('/api/memory-entries/entry-2')
  assert.equal(noTrace.json.context.hit, null)
  // Unauthenticated stays refused.
  assert.equal((await call('/api/memory-entries/entry-1', { token: null })).status, 401)
})

test('an unexpected 500 answers fixed Chinese copy — never the raw error.message (paths stay in the log)', async (t) => {
  const { store, call } = await servePage(t)
  addEntry(store, 'entry-boom')
  const original = store.getMemoryEntry
  store.getMemoryEntry = () => { throw new Error('boom at /home/owner/secret/life.db line 42') }
  const prevError = console.error
  console.error = () => {}
  try {
    const res = await call('/api/memory-entries/entry-boom')
    assert.equal(res.status, 500, JSON.stringify(res.json))
    assert.equal(res.json.ok, false)
    assert.equal(res.json.error, '本地服务处理这次请求时出错了，本次操作没有完成。请稍后重试；若一直失败，请查看本地服务日志。')
    assert.equal(res.text.includes('/home/owner/secret'), false, 'filesystem path must not leak')
    assert.equal(res.text.includes('boom at'), false, 'internal error sentence must not leak')
  } finally {
    console.error = prevError
    store.getMemoryEntry = original
  }
})

/* ------------------ vm/DOM behaviour of the 3210 page -------------------- */

function detailRoutes() {
  const guardState = { policy: null }
  const tagState = [{ dim: 'state', value: 'warmth', source: 'rule', state: 'active' }, { dim: 'time_band', value: 'morning', source: 'rule', state: 'active' }]
  const routes = {
    '/api/memory-entries/entry-1': {
      ok: true, entry: { id: 'entry-1', content: '每周五跑步' }, change: {}, revision_chain: [], sources: [],
      tags: [{ dim: 'state', value: 'warmth', source: 'rule', state: 'active' }, { dim: 'time_band', value: 'morning', source: 'owner', state: 'active' }],
      guard: null,
      context: { enabled: true, hit: { dims: [{ dim: 'topic' }, { dim: 'state' }], score: 0.3 } },
    },
    '/api/memory-entries/entry-2': {
      ok: true, entry: { id: 'entry-2', content: '没有命中' }, change: {}, revision_chain: [], sources: [],
      tags: [], guard: null, context: { enabled: true, hit: null },
    },
    '/api/memory-entries/entry-3': {
      ok: true, entry: { id: 'entry-3', content: '开关关着' }, change: {}, revision_chain: [], sources: [],
      tags: [], guard: null, context: { enabled: false, hit: { dims: [{ dim: 'topic' }], score: 0.3 } },
    },
    '/api/memory-entries/entry-4': () => ({
      ok: true, entry: { id: 'entry-4', content: '准备设 guard' }, change: {}, revision_chain: [], sources: [],
      tags: [], guard: guardState.policy ? { policy: guardState.policy } : null,
      context: { enabled: true, hit: null },
    }),
    '/api/memory-entries/entry-5': () => ({
      ok: true, entry: { id: 'entry-5', content: '一键去掉' }, change: {}, revision_chain: [], sources: [],
      tags: tagState.map((tag) => ({ ...tag })), guard: null,
      context: { enabled: true, hit: null },
    }),
    '/api/guards': ({ body }) => { guardState.policy = body && body.policy ? body.policy : guardState.policy; return { ok: true } },
    '/api/context/tags/retire': () => { tagState[0].state = 'retired'; return { ok: true, changed: true } },
  }
  return routes
}

async function renderDetail(h, id) {
  const card = h.doc.createElement('article')
  h.context.__card = card
  vm.runInContext(`showEntryDetail(${JSON.stringify(id)}, __card)`, h.context)
  await settle()
  return card
}

test('tag values show blame-free Chinese (state/time_band); why-line only from an actual hit and switch on', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html, detailRoutes())

  const card1 = await renderDetail(h, 'entry-1')
  const text1 = textOf(card1)
  assert.match(text1, /状态：暖意/, 'state=warmth renders as 暖意')
  assert.match(text1, /时段：早晨/, 'time_band=morning renders as 早晨')
  assert.equal(text1.includes('warmth'), false, 'raw state enum never shows')
  assert.equal(text1.includes('morning'), false, 'raw time_band enum never shows')
  assert.match(text1, /自动标记/, 'rule-sourced tag shows the 自动标记 badge')
  assert.match(text1, /你加的/, 'owner-sourced tag shows the 你加的 badge')
  assert.match(text1, /为什么想起：这轮它和你的消息在「话题、状态」上对得上，所以排得靠前了一点。/, 'one sentence from the recorded dims')
  assert.equal(text1.includes('挤掉'), false, 'no "won\'t crowd out others" promise (injection budget is 3)')
  assert.equal(text1.includes('不会把别的记忆'), false)

  // A trace with no hit → no explanation line at all.
  const card2 = await renderDetail(h, 'entry-2')
  assert.equal(textOf(card2).includes('为什么想起'), false, 'no trace hit => no why-line')
  // Context switch off → no explanation even if a stale hit is present.
  const card3 = await renderDetail(h, 'entry-3')
  assert.equal(textOf(card3).includes('为什么想起'), false, 'switch off => no why-line')
})

test('guard set is two-step: first click only arms and says 不删原文; second click POSTs confirmed:true; revoke stays C-08', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html, detailRoutes())
  const card = await renderDetail(h, 'entry-4')
  const arm = (label) => findOne(card, (node) => node.tagName === 'BUTTON' && textOf(node) === label)
  const neverBtn = arm('不再主动提起（保留，随导出）')
  assert.ok(neverBtn, 'idle never_mention button exists')
  neverBtn.click()
  await settle()
  assert.equal(h.calls.some((c) => c.url === '/api/guards'), false, 'first click must not send anything')
  assert.equal(textOf(neverBtn), '确认设为不再主动提起（不删原文）', 'confirm state says 不删原文')
  const armed = findOne(card, (node) => node.tagName === 'BUTTON' && /确认设为不再主动提起（不删原文）/.test(textOf(node)))
  assert.ok(armed, 'the armed button is the same control')
  armed.click()
  await settle()
  const setters = h.calls.filter((c) => c.url === '/api/guards' && c.method === 'POST')
  assert.equal(setters.length, 1, 'second click sends exactly one request')
  assert.deepEqual(setters[0].body, { targetKind: 'memory_entry', targetId: 'entry-4', policy: 'never_mention', confirmed: true })
  assert.match(textOf(card), /已设为「不再主动提起/, 'a set guard is re-rendered in the detail')
  assert.match(textOf(card), /解除需要 C-08 授权/, 'revoke is still described as C-08 gated')

  // The private choice is also two-step and names the right policy.
  const h2 = makeHarness(html, detailRoutes())
  const card2 = await renderDetail(h2, 'entry-4')
  const privBtn = findOne(card2, (node) => node.tagName === 'BUTTON' && textOf(node) === '隐私隐藏（保留，导出默认跳过）')
  assert.ok(privBtn, 'idle private button exists')
  privBtn.click()
  await settle()
  assert.equal(h2.calls.some((c) => c.url === '/api/guards'), false)
  assert.equal(textOf(privBtn), '确认设为隐私隐藏（不删原文）')
  privBtn.click()
  await settle()
  const posts = h2.calls.filter((c) => c.url === '/api/guards' && c.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.policy, 'private')
  assert.equal(posts[0].body.confirmed, true)
})

test('detail re-render replaces the old holder: one tag editor, one tag row, no stale 去掉 button after one-click remove', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html, detailRoutes())

  const card = await renderDetail(h, 'entry-5')
  const countEditors = () => findAll(card, (node) => node.tagName === 'BUTTON' && textOf(node) === '加标签').length
  const countHolders = () => findAll(card, (node) => String(node.className || '').includes('entry-detail')).length
  assert.equal(countEditors(), 1, 'one tag editor after the first render')
  assert.equal(countHolders(), 1, 'one detail holder after the first render')

  // Render the same detail again (as a save/guard/restore would): still one.
  await renderDetail(h, 'entry-5')
  assert.equal(countEditors(), 1, 'a second render must not append a second editor')
  assert.equal(countHolders(), 1, 'a second render must not append a second holder')

  // One-click remove: active tag -> retire POST, then the re-render shows 恢复
  // and there is no leftover/stale 去掉 button from the previous render.
  const removeBtn = findOne(card, (node) => node.tagName === 'BUTTON' && textOf(node) === '去掉')
  assert.ok(removeBtn, 'an active tag offers 一键去掉')
  removeBtn.click()
  await settle()
  const retire = h.calls.find((c) => c.url === '/api/context/tags/retire' && c.method === 'POST')
  assert.ok(retire, '一键去掉 POSTs /api/context/tags/retire')
  assert.deepEqual(retire.body, { ownerKind: 'memory_entry', ownerId: 'entry-5', dim: 'state', value: 'warmth' })
  assert.equal(countEditors(), 1, 'still exactly one tag editor after re-render')
  assert.equal(countHolders(), 1, 'still exactly one detail holder after re-render')
  const removes = findAll(card, (node) => node.tagName === 'BUTTON' && textOf(node) === '去掉')
  assert.equal(removes.length, 1, 'only the other active tag (time_band) still offers 去掉 — no stale duplicate from the old render')
  assert.equal(findAll(card, (node) => node.tagName === 'BUTTON' && textOf(node) === '恢复').length, 1, 'the retired tag now offers 恢复')
  assert.match(textOf(card), /时段：早晨/ , 'the other tag row survived the re-render')
})

test('guard badge distinguishes private (已设为隐私隐藏) from never_mention (已设为不再提起)', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html)
  const box = h.doc.createElement('div')
  h.context.__box = box
  const item = { type: 'memory_entry', id: 'entry-x', kind: 'fact', content: '示例', created_at: 1000, strength: 0.5, source_count: 1 }
  vm.runInContext(`renderEntryCard(${JSON.stringify({ ...item, guard_policy: 'private' })}, __box)`, h.context)
  assert.match(textOf(box), /已设为隐私隐藏/)
  assert.equal(textOf(box).includes('已设为不再提起'), false)
  const box2 = h.doc.createElement('div')
  h.context.__box2 = box2
  vm.runInContext(`renderEntryCard(${JSON.stringify({ ...item, guard_policy: 'never_mention' })}, __box2)`, h.context)
  assert.match(textOf(box2), /已设为不再提起/)
  assert.equal(textOf(box2).includes('已设为隐私隐藏'), false)
})

test('quiet-organize overview disclosure shows whenever noticeSeen !== true, even when the switch is off', async (t) => {
  const { html } = await servePage(t)
  const observability = {
    embed: {}, backup: {}, budget: {}, selfState: {}, traces: {}, processes: {}, heartbeat: {}, usageSignal: {},
    quietOrganize: { enabled: false, lastStatus: null, newKept: null, archived: null },
    sleep: { noticeSeen: false }, goals: { items: [] },
  }
  const h = makeHarness(html, { '/api/observability': () => observability })
  const notice = h.elementById('healthNotice')
  vm.runInContext('loadObservability()', h.context)
  await settle()
  assert.equal(notice.hidden, false, 'unacknowledged notice shows even with quiet organize off')
  assert.match(notice.textContent, /安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做/)

  observability.sleep.noticeSeen = true
  vm.runInContext('loadObservability()', h.context)
  await settle()
  assert.equal(notice.hidden, true, 'acknowledged notice stays hidden')
})

test('a failed request shows fixed Chinese copy in the result box — never error.message', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html, {
    '/api/status': { ok: true, db: '/tmp/life.db', counts: {} },
    '/api/lifecycle': { state: 'active', epoch: 1 },
  })
  await settle()
  vm.runInContext("fetch = async () => { throw new TypeError('connect failed at /home/owner/secret/sock') }", h.context)
  const prevError = console.error
  console.error = () => {}
  try {
    vm.runInContext("call('/api/status')", h.context)
    await settle()
  } finally {
    console.error = prevError
  }
  const out = h.elementById('out')
  assert.match(out.textContent, /请求失败：连接本地 life 服务失败/)
  assert.equal(out.textContent.includes('/home/owner/secret'), false, 'the raw network message is logged, not shown')
  assert.match(h.elementById('flash').textContent, /无法连接本地 life 服务/)
})

test('new-panel internal names are shown in Chinese: entity type, relation kind, evidence, surface, conflict table, import lines', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html)

  // Graph rendering: entity types, relation kind, evidence kinds.
  const graph = {
    entities: [
      { id: 'e1', type: 'person', canonicalName: '小明', aliases: [] },
      { id: 'e2', type: 'project', canonicalName: '记忆插件', aliases: [] },
    ],
    relations: [
      { fromEntityId: 'e1', toEntityId: 'e2', kind: 'works_on', evidence: [{ evidenceKind: 'episode', evidenceRef: 'episode:abc#1' }] },
    ],
    candidates: [
      { id: 'c1', kind: 'entity', payload: { name: '新对象', type: 'org' }, evidenceRefs: [] },
      { id: 'c2', kind: 'relation', payload: { fromName: '小明', toName: '记忆插件', kind: 'uses' }, evidenceRefs: [] },
    ],
    pending: 2,
  }
  vm.runInContext(`renderGraph(${JSON.stringify(graph)})`, h.context)
  const entText = textOf(h.elementById('graphEntities'))
  assert.match(entText, /人物/)
  assert.match(entText, /项目/)
  assert.equal(visibleTextOf(h.elementById('graphEntities')).includes('person'), false, 'entity type enum not shown raw')
  const relText = textOf(h.elementById('graphRelations'))
  assert.match(relText, /参与/, 'relation kind works_on -> 参与')
  assert.equal(visibleTextOf(h.elementById('graphRelations')).includes('works_on'), false, 'raw relation kind only in details')
  assert.match(relText, /证据：对话片段/, 'evidence kind episode -> 对话片段')
  assert.equal(visibleTextOf(h.elementById('graphRelations')).includes('证据：episode'), false)
  assert.match(relText, /episode:abc#1/, 'raw evidence ref stays available in the collapsed details')
  const candText = textOf(h.elementById('graphCandidates'))
  assert.match(candText, /组织/, 'candidate entity type org -> 组织')
  assert.match(candText, /使用/, 'candidate relation kind uses -> 使用')
  const candVisible = visibleTextOf(h.elementById('graphCandidates'))
  assert.equal(candVisible.includes('org'), false, 'candidate entity type raw not visible')
  assert.equal(candVisible.includes('uses'), false, 'candidate relation kind raw not visible')

  // Graph-extraction gates: no raw surface / budget-phase enum in the text.
  vm.runInContext(`renderGraphCard({ settings: { enabled: true, disclosure: { seen: true }, egressSurface: 'graph_extraction', budgetPhase: 'graph_extract', dataScope: '数据范围示例', budget: { used: 0, cap: 2 } }, pending: 0 })`, h.context)
  const gatesText = textOf(h.elementById('graphExtractionGates'))
  assert.match(gatesText, /外发前必须通过外发闸门/)
  const gatesVisible = visibleTextOf(h.elementById('graphExtractionGates'))
  assert.equal(gatesVisible.includes('surface='), false, 'raw surface= only lives in the collapsed details')
  assert.equal(gatesVisible.includes('graph_extract'), false)
  assert.match(gatesText, /surface=graph_extraction/, 'the raw values stay available in details')

  // Import preview: schema / add / update / guard lines and conflict table.
  vm.runInContext(`renderImportSummary({ add: 2, update: 1, skip_tombstoned: 0, skip_purged: 0, conflicts: 1, guards: 1, summary: { lines: ['schema 5 → 6', 'add 2 · update 1 · conflict 1', 'guard 1 条'], conflicts: [{ table: 'memoryEntries', title: '一条冲突', at: 1 }] } })`, h.context)
  const summary = h.elementById('importPreviewSummary')
  const visible = (summary.children || []).filter((child) => child.tagName !== 'DETAILS').map(textOf).join('')
  assert.match(visible, /数据结构版本 v5 → v6/)
  assert.match(visible, /新增 2 条 · 更新 1 条 · 冲突 1 条/)
  assert.match(visible, /不再提起\/隐私标记 1 条/)
  assert.match(visible, /一条冲突 · 长期记忆/, 'conflict table is a Chinese label')
  assert.equal(visible.includes('memoryEntries'), false, 'raw table key not visible')
  assert.equal(visible.includes('add 2'), false, 'raw add/update line not visible')
})

test('docs empty state points at the editor form below; the guard-revoke guidance names the real C-08 fields', async (t) => {
  const { html } = await servePage(t)
  const h = makeHarness(html, { '/api/documents': { ok: true, items: [] } })
  vm.runInContext('loadDocs()', h.context)
  await settle()
  const empty = h.elementById('docEmpty').textContent
  assert.match(empty, /在下面「新建资料」里写好标题和正文/, 'empty state points at the existing editor form')
  assert.equal(empty.includes('点上面'), false, 'no pointer to a button that does not exist')

  // Audit P2-11: the revoke flow reads dAuth/dSession/dEpoch inside the 维护
  // tab's delete danger zone — there is no separate 「高级授权栏」.
  assert.equal(html.includes('「维护」页的高级授权栏'), false, 'the old wrong location must be gone')
  assert.match(html, /「维护」页「删除（危险区）」的「高级：C-08 授权绑定」/)
  assert.match(html, /第一次点击只是准备，再点一次才生效；解除需要 C-08 授权/)
  // Legacy term "语义检索" is gone from the 3210 page; only 语义索引 remains.
  assert.equal(html.includes('语义检索'), false)
})
