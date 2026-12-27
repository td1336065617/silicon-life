/**
 * v0.9 audit fixes (UX):
 *   - target-bound C-08 delete/purge: the three auth sections have targets
 *     inputs, `processAuthFields` forwards them as an array, and the real
 *     endpoints return 200 for a target-bound grant (previously always 403);
 *   - the notice gate: enabling controls are disabled until acknowledged and
 *     ticking the checkbox no longer sends acknowledgeNotice on the owner's
 *     behalf (POST without ack -> 409, notice stays unseen);
 *   - user-visible layer source / affect kind / process status render as
 *     Chinese labels, never as raw enum words.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { LifeStore } from './index.mjs'
import { readProcessSwitches } from './process-runner.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'fix-v09-ui-test-token-2026'
const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase()
    this.nodeType = 1
    this.attrs = new Map()
    this.children = []
    this.parentNode = null
    this.className = ''
    this.textContent = ''
    this.value = ''
    this.hidden = false
    this.disabled = false
    this.checked = false
    this.style = {}
  }
  get firstChild() { return this.children.length > 0 ? this.children[0] : null }
  setAttribute(name, value) { this.attrs.set(String(name), String(value)) }
  getAttribute(name) { return this.attrs.has(String(name)) ? this.attrs.get(String(name)) : null }
  removeAttribute(name) { this.attrs.delete(name) }
  querySelectorAll() { return [] }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.children.push(child)
    return child
  }
  removeChild(child) {
    const index = this.children.indexOf(child)
    if (index >= 0) { this.children.splice(index, 1); child.parentNode = null }
    return child
  }
  addEventListener() {}
}

function textOf(node) {
  let out = typeof node.textContent === 'string' ? node.textContent : ''
  for (const child of node.children ?? []) out += '\n' + textOf(child)
  return out
}

let pageHtmlCache = null

async function fetchServedHtml() {
  if (pageHtmlCache !== null) return pageHtmlCache
  const dir = mkdtempSync(join(tmpdir(), 'life-fix-v09-ui-html-'))
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({ store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { host: `127.0.0.1:${server.address().port}` } })
    pageHtmlCache = await res.text()
    return pageHtmlCache
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

function createHarness(pageHtml, routes = {}) {
  const calls = []
  const byId = new Map()
  const elementById = (id) => {
    if (!byId.has(id)) byId.set(id, new FakeElement('div'))
    return byId.get(id)
  }
  const fetchImpl = async (url, init = {}) => {
    const path = String(url)
    calls.push({ path, method: init.method || 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body) })
    const handler = routes[path] ?? routes[path.split('?')[0]]
    const body = handler ? (typeof handler === 'function' ? handler(calls[calls.length - 1]) : handler) : { ok: true }
    return { ok: true, status: body && body.__status ? body.__status : 200, async json() { return body } }
  }
  const script = pageHtml.slice(pageHtml.indexOf('<script>') + '<script>'.length, pageHtml.lastIndexOf('</script>'))
  const sandbox = {
    document: {
      getElementById: elementById,
      createElement: (tag) => new FakeElement(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
      querySelectorAll: () => [],
    },
    fetch: fetchImpl, console, setTimeout, clearTimeout,
    navigator: { clipboard: { writeText: async () => {} } },
  }
  const context = vm.createContext(sandbox)
  new vm.Script(script, { filename: 'ui-fix-v09-page.js' }).runInContext(context)
  return { calls, byId, elementById, exposed: (name) => vm.runInContext(name, context) }
}

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setTimeout(resolve, 10))
}

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-fix-v09-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({
    store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN,
    ledgerPath: join(dir, 'ledger.db'), hwmPath: join(dir, 'ledger.hwm'),
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  return { dir, store, call, base }
}

test('v0.9 fix (UX-targets): the three auth sections have targets inputs and processAuthFields forwards them as an array', async () => {
  const page = await fetchServedHtml()
  for (const id of ['relTargets', 'selfTargets', 'pTargets']) assert.ok(page.includes(`id="${id}"`), `missing targets input ${id}`)
  assert.equal(page.includes('targets，可留空'), false, 'contradictory placeholder must be gone')
  const h = createHarness(page)
  await settle()
  for (const prefix of ['rel', 'self', 'p']) {
    h.elementById(prefix + 'Auth').value = 'auth-1'
    h.elementById(prefix + 'Session').value = 'session:s'
    h.elementById(prefix + 'Epoch').value = '1'
    h.elementById(prefix + 'Targets').value = ''
    const without = JSON.parse(JSON.stringify(h.exposed('processAuthFields')(prefix)))
    assert.deepEqual(without, { authorizationRef: 'auth-1', sessionRef: 'session:s', epoch: 1 })
    h.elementById(prefix + 'Targets').value = ' t1 , t2 ,, '
    assert.deepEqual(JSON.parse(JSON.stringify(h.exposed('processAuthFields')(prefix))), {
      authorizationRef: 'auth-1', sessionRef: 'session:s', epoch: 1, targets: ['t1', 't2'],
    })
  }
})

test('v0.9 fix (UX-targets): delete evidence/relationship/affect and purge succeed via the UI payload under a target-bound grant', async (t) => {
  const page = await fetchServedHtml()
  const h = createHarness(page)
  await settle()
  const { store, call } = await boot(t)
  store.db.prepare(`INSERT INTO relationships
    (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES ('rel:default:alice', 'default', 'alice', '和 alice 相处轻松', '[]', ?, 2, 0, NULL, 3)`).run(NOW - 1000)
  store.addRelationshipEvidence({
    id: 'relev:1', subjectId: 'default', relationshipId: 'rel:default:alice', evidenceKind: 'episode_mention',
    evidenceRef: 'episode:e1#h1', sourceKey: 'episode:e1', polarity: 'support', excerptHash: 'h1',
    observedAt: NOW - 2000, createdAt: NOW - 2000,
  })
  store.addRelationshipEvidence({
    id: 'relev:2', subjectId: 'default', relationshipId: 'rel:default:alice', evidenceKind: 'episode_mention',
    evidenceRef: 'episode:e2#h2', sourceKey: 'episode:e2', polarity: 'support', excerptHash: 'h2',
    observedAt: NOW - 1000, createdAt: NOW - 1000,
  })
  store.addAffectMarker({
    id: 'affect:1', subjectId: 'default', kind: 'warmth', intensity: 0.6,
    causeSummary: '对方回复变短', evidenceRefs: ['episode:e1#h1'], state: 'active',
    createdAt: NOW - 500, expiresAt: NOW + 3_600_000,
  })
  // Target-bound C-08 grant (the case that used to 403 from the page).
  store.createOwnerAuthorization({
    authorizationId: 'auth-targets', subjectId: 'default', action: 'deleted', grantedBy: 'owner',
    decisionCode: 'owner_request', expiresAt: Date.now() + 3_600_000, grantorSessionRef: 'session:s',
    grantorEpoch: 1, scope: { action: 'deleted' }, targets: ['t1', 't2'],
  })
  const fill = (prefix, targets) => {
    h.elementById(prefix + 'Auth').value = 'auth-targets'
    h.elementById(prefix + 'Session').value = 'session:s'
    h.elementById(prefix + 'Epoch').value = '1'
    h.elementById(prefix + 'Targets').value = targets
    return h.exposed('processAuthFields')(prefix)
  }
  const rels = await call('/api/relationships')
  assert.equal(rels.status, 200)
  const rel = rels.json.items[0]
  assert.equal(rel.evidence.length, 2)

  // Without targets the target-bound grant is refused (and nothing is deleted).
  const noTargets = await call('/api/relationship-evidence/delete', {
    method: 'POST', body: { handle: rel.evidence[0].handle, ...fill('rel', '') },
  })
  assert.equal(noTargets.status, 403, noTargets.text)
  assert.equal(noTargets.json.code, 'DELETE_AUTHORIZATION_TARGETS_REQUIRED')

  const delEvidence = await call('/api/relationship-evidence/delete', {
    method: 'POST', body: { handle: rel.evidence[0].handle, ...fill('rel', 't1, t2') },
  })
  assert.equal(delEvidence.status, 200, delEvidence.text)
  const delRel = await call(`/api/relationships/${encodeURIComponent(rel.relationship)}`, {
    method: 'DELETE', body: fill('rel', 't1'),
  })
  assert.equal(delRel.status, 200, delRel.text)
  const selfState = await call('/api/self-state')
  const delAffect = await call('/api/affect/delete', {
    method: 'POST', body: { handle: selfState.json.affects[0].handle, ...fill('self', 't1') },
  })
  assert.equal(delAffect.status, 200, delAffect.text)
  const purge = await call('/api/processes/purge', { method: 'POST', body: fill('p', 't1') })
  assert.equal(purge.status, 200, purge.text)
  assert.equal(purge.json.ok, true)
})

test('v0.9 fix (UX-notice): enabling controls are disabled until acknowledged, ticking sends no acknowledgeNotice, and POST without ack is 409 without setting seen', async (t) => {
  const page = await fetchServedHtml()
  assert.equal(/id="processesEnabled"[^>]*disabled/.test(page), true, 'processes checkbox must start disabled')
  assert.equal(/id="heartbeatEnabled"[^>]*disabled/.test(page), true, 'heartbeat checkbox must start disabled')
  const script = page.slice(page.indexOf('<script>') + '<script>'.length, page.lastIndexOf('</script>'))
  const saveSwitch = script.slice(script.indexOf('async function saveProcessesSwitch'), script.indexOf('async function saveHeartbeatSwitch'))
  assert.equal(saveSwitch.includes('acknowledgeNotice'), false, 'ticking the checkbox must not acknowledge the notice')
  const enableFn = script.slice(script.indexOf('async function enableProcesses'), script.indexOf('async function disableProcesses'))
  assert.ok(enableFn.includes('acknowledgeNotice: true'), 'the explicit 开启 button is the acknowledging action')

  const h = createHarness(page, {
    '/api/processes/status': { switches: { processes: false, heartbeat: false, usedWriteback: false }, notice: { seen: false }, processes: [] },
    '/api/settings/processes': { ok: true },
  })
  await settle()
  h.exposed('refreshProcessSettings')()
  await settle()
  assert.equal(h.elementById('processesEnabled').disabled, true)
  assert.equal(h.elementById('heartbeatEnabled').disabled, true)
  h.calls.length = 0
  h.exposed('saveProcessesSwitch')(true)
  await settle()
  const post = h.calls.find((entry) => entry.path === '/api/settings/processes' && entry.method === 'POST')
  assert.deepEqual(post.body, { processes: true })

  // After acknowledgement the controls unlock.
  const h2 = createHarness(page, {
    '/api/processes/status': { switches: { processes: true, heartbeat: true, usedWriteback: false }, notice: { seen: true }, processes: [] },
  })
  await settle()
  h2.exposed('refreshProcessSettings')()
  await settle()
  assert.equal(h2.elementById('processesEnabled').disabled, false)
  assert.equal(h2.elementById('heartbeatEnabled').disabled, false)

  const { store, dir, call } = await boot(t)
  const refused = await call('/api/settings/processes', { method: 'POST', body: { processes: true } })
  assert.equal(refused.status, 409, refused.text)
  assert.equal(refused.json.code, 'PROCESSES_NOTICE_REQUIRED')
  assert.equal(readProcessSwitches({ root: dir, env: {} }).processes, false)
  assert.equal(store.db.prepare("SELECT * FROM audit_log WHERE event = 'processes_notice_seen'").get(), undefined)
  const status = await call('/api/processes/status')
  assert.equal(status.json.notice.seen, false)
})

test('v0.9 fix (UX-labels): rendered layer source / affect kind / process status use Chinese labels and never show raw enum words', async () => {
  const page = await fetchServedHtml()
  const h = createHarness(page, {
    '/api/self-state': {
      ok: true,
      layers: [
        { layer: 'slow', label: '慢层（长期主题）', present: true, version: 2, text: '慢层文本', source: 'narrative', sourceCount: 2, updatedAt: NOW },
        { layer: 'mid', label: '中层（近来完成的事）', present: false, version: null, text: null, source: null, sourceCount: 0 },
        { layer: 'fast', label: '此刻（当下情绪）', present: true, version: 1, text: '此刻文本', source: 'sentiment', sourceCount: 1, updatedAt: NOW },
      ],
      affects: [{ handle: 'afh_x', kind: 'warmth', intensity: 0.5, createdAt: NOW }],
    },
    '/api/processes/status': {
      ok: true,
      switches: { processes: true, heartbeat: true, usedWriteback: false },
      notice: { seen: true },
      processes: [
        { process: 'sentiment', lastRunAt: NOW, lastStatus: 'succeeded', paused: false },
        { process: 'relationship', lastRunAt: NOW, lastStatus: 'skipped_no_work', paused: false },
      ],
    },
  })
  await settle()
  h.exposed('loadSelfLayers')()
  h.exposed('refreshProcessSettings')()
  await settle()
  const selfText = textOf(h.elementById('selfLayerCards'))
  const processText = textOf(h.elementById('processItems'))
  assert.ok(selfText.includes('来源 反思叙述'), selfText)
  assert.ok(selfText.includes('此刻情绪标记 · 温暖'), selfText)
  assert.ok(processText.includes('已完成'), processText)
  assert.ok(processText.includes('没有新内容'), processText)
  for (const raw of ['narrative', 'sentiment', 'warmth', 'succeeded', 'skipped_no_work']) {
    assert.equal(selfText.includes(raw), false, `self-state card must not show raw enum ${raw}`)
    assert.equal(processText.includes(raw), false, `process list must not show raw enum ${raw}`)
  }
})

test('v0.9 fix (write-response redaction): write responses (and their folded JSON) carry no bare id and no db path', async (t) => {
  const { store, call, dir } = await boot(t)
  store.appendEpisode({ id: 'ep-1', subjectId: 'default', content: 'old' })
  const res = await call('/api/memory/update', { method: 'POST', body: { id: 'ep-1', content: 'new', reason: 'fix' } })
  assert.equal(res.status, 200, res.text)
  assert.equal(res.text.includes('ep-1'), false, 'bare target id must not be echoed')
  assert.equal(res.text.includes(dir), false, 'db path must not be echoed')
  assert.match(res.json.writeGate.targetId, /^tg_[0-9a-f]{16}$/)
  assert.match(res.json.writeGate.queueKey, /^wq_[0-9a-f]{16}$/)
})

test('v0.9 fix (UX-labels-2): sleep timeline receipts, memory role/kind and conflict status use Chinese labels', async () => {
  const page = await fetchServedHtml()
  const now = Date.now()
  const h = createHarness(page, {
    '/api/timeline': {
      ok: true, total: 1,
      items: [{ type: 'sleep', status: 'succeeded', createdAt: now, newKept: 2, archived: 1 }],
    },
    '/api/sleep/runs': { ok: true, items: [{ status: 'succeeded', startedAt: now, finishedAt: now }] },
    '/api/memories': {
      ok: true, total: 2,
      items: [
        { id: 'm1', role: 'user', kind: 'fact', content: '正文一', created_at: now },
        { id: 'm2', role: 'assistant', kind: 'preference', content: '正文二', created_at: now, conflicts: [{ id: 'c1', status: 'open', reason: '说法不同' }] },
      ],
    },
  })
  await settle()
  h.exposed('loadTimelinePage')(0)
  h.exposed('loadMemories')()
  await settle()
  const timelineText = textOf(h.elementById('timelineGrouped'))
  const memText = textOf(h.elementById('vizCards'))
  assert.ok(timelineText.includes('已完成'), timelineText)
  assert.equal(timelineText.includes('succeeded'), false, timelineText)
  assert.ok(memText.includes('用户 / 事实'), memText)
  assert.ok(memText.includes('助手 / 偏好'), memText)
  assert.ok(memText.includes('待处理'), memText)
  for (const raw of ['succeeded', 'user', 'assistant', 'fact', 'preference', 'open']) {
    assert.equal(new RegExp('\\b' + raw + '\\b').test(memText), false, `memory list must not show raw enum ${raw}`)
  }
})
