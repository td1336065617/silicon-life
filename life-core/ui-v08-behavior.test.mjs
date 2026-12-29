/**
 * Batch 5 behavior over the real HTTP server (token-protected, real SQLite):
 * health summary, settings bridge, turn-tail, long-term entries (+change
 * card), recall-traces redaction, candidates total/sort/filter, timeline
 * kind/total/from-to, restore-original correction, embeddings rebuild gate.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createRecallTraceStore } from './recall-trace.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-v08-behavior-test-token-2026'

function entry(store, { id, content, tier = 'standard', supersedes = null, episodes = [], candidate = null }) {
  store.insertMemoryEntry({
    id, subject_id: 'default', kind: 'fact', content, status: 'active', tier,
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.7, strength: 0.9,
    supersedes_json: supersedes ? JSON.stringify(supersedes) : null,
    evidence_refs_json: JSON.stringify(episodes.map((ep) => ({ type: 'episode', id: ep }))
      .concat([{ type: 'candidate', id: candidate || ('cand-' + id) }])),
    created_at: 1000 + episodes.length, updated_at: 2000,
  })
}

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-v08-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  try {
    return await fn({ store, call })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('health summary + settings bridge (notice card, one-click off, turn-tail mode, embed switch)', async () => {
  await withServer(async ({ store, call }) => {
    store.ensureLifecycle('default')
    const unauth = await call('/api/observability', { token: null })
    assert.equal(unauth.status, 401)

    const obs = await call('/api/observability')
    assert.equal(obs.status, 200)
    assert.equal(obs.json.ok, true)
    for (const key of ['backup', 'budget', 'selfState', 'traces', 'lease', 'sleep', 'embed', 'quietOrganize', 'goals', 'turnTail']) {
      assert.ok(key in obs.json, `observability missing ${key}`)
    }
    assert.equal(obs.json.backup.lastAt, null)
    assert.equal(obs.json.turnTail.mode, 'silent')
    assert.equal(obs.json.quietOrganize.enabled, null)

    // enable quiet organize WITHOUT acknowledging the notice -> noticeRequired, still not seen
    const enable = await call('/api/settings/quiet-organize', { method: 'POST', body: { enabled: true } })
    assert.equal(enable.status, 200)
    assert.equal(enable.json.enabled, true)
    assert.equal(enable.json.noticeRequired, true)
    const afterEnable = await call('/api/settings')
    assert.equal(afterEnable.json.quietOrganize.enabled, true)
    assert.equal(afterEnable.json.quietOrganize.noticeSeen, false)
    assert.equal(afterEnable.json.embed.enabled, true)

    // acknowledging marks the notice seen (and survives a settings re-read)
    const ack = await call('/api/settings/quiet-organize', { method: 'POST', body: { enabled: true, acknowledgeNotice: true } })
    assert.equal(ack.status, 200)
    assert.equal(ack.json.noticeRequired, false)
    assert.equal((await call('/api/settings')).json.quietOrganize.noticeSeen, true)
    // one-click off
    const off = await call('/api/settings/quiet-organize', { method: 'POST', body: { enabled: false } })
    assert.equal(off.json.enabled, false)
    assert.equal((await call('/api/observability')).json.quietOrganize.enabled, false)
    // bad payload -> 400, nothing written
    assert.equal((await call('/api/settings/quiet-organize', { method: 'POST', body: { enabled: 'yes' } })).status, 400)
    assert.equal((await call('/api/settings/turn-tail', { method: 'POST', body: { mode: 'bogus' } })).status, 400)
    assert.equal((await call('/api/settings/turn-tail', { method: 'POST', body: { mode: 'transparent' } })).json.mode, 'transparent')
    assert.equal((await call('/api/settings/embed', { method: 'POST', body: { enabled: false } })).json.enabled, false)
    const settings = await call('/api/settings')
    assert.equal(settings.json.turnTail.mode, 'transparent')
    assert.equal(settings.json.embed.enabled, false)
  })
})

test('turn-tail endpoints: exact turn match, mismatch hidden, detail has no raw ids', async () => {
  await withServer(async ({ store, call }) => {
    store.ensureLifecycle('default')
    store.addSubject('default', 'test')
    store.appendEpisode({ id: 'e1', subjectId: 'default', sessionId: 'sess-1', turnId: '2', content: '我们约好周五去看展', sourceId: 'src1' })
    const traces = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
    traces.save({ id: 'recall:sess-1:2', sessionId: 'sess-1', turnId: '2', turnKey: 'sess-1:2', cue: '看展', selected: [{ id: 'e1' }], injected: [{ id: 'e1' }], checked: [{ id: 'e1', score: 0.9, tokens: 8, source_kind: 'episode', semanticScore: 0.9 }], budget: { maxItems: 3, maxTokens: 800, usedItems: 1, usedTokens: 8 } })
    const hit = await call('/api/turn-tail?sessionId=sess-1&turn=2&seq=77')
    assert.equal(hit.json.visible, true)
    assert.equal(hit.json.recalled, 1)
    assert.deepEqual(Object.keys(hit.json).sort(), ['encoded', 'injected', 'recalled', 'suppressed', 'suppressedReasons', 'traceId', 'turnKey', 'visible'])
    const miss = await call('/api/turn-tail?sessionId=sess-1&turn=3')
    assert.equal(miss.json.visible, false)
    assert.equal(miss.json.recalled, 0)
    const detail = await call('/api/turn-tail/detail?traceId=' + encodeURIComponent(hit.json.traceId))
    assert.equal(detail.status, 200)
    assert.equal(detail.json.total, hit.json.recalled)
    assert.equal(detail.text.includes('"e1"'), false)
    assert.equal(detail.text.includes('score'), false)
    assert.equal((await call('/api/turn-tail/detail?traceId=nope')).status, 404)
    assert.equal((await call('/api/turn-tail/detail')).status, 400)
  })
})

test('memory-entries list/detail: source_count, revision chain, change card with new-conversation count', async () => {
  await withServer(async ({ store, call }) => {
    store.ensureLifecycle('default')
    store.addSubject('default', 'test')
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '旧对话一', createdAt: 10 })
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '旧对话二', createdAt: 20 })
    store.appendEpisode({ id: 'e3', subjectId: 'default', content: '新对话', createdAt: 30 })
    entry(store, { id: 'm1', content: '以前记作：喜欢绿茶', episodes: ['e1'] })
    entry(store, { id: 'm2', content: '现在改为：喜欢乌龙茶', episodes: ['e1', 'e3'], supersedes: ['m1'], tier: 'core' })
    const list = await call('/api/memory-entries?limit=10&offset=0')
    assert.equal(list.status, 200)
    assert.equal(list.json.total, 2)
    const m1 = list.json.items.find((x) => x.id === 'm1')
    assert.equal(m1.source_count, 1)
    assert.equal(m1.core, false)
    assert.equal(m1.tier, 'standard')
    const m2 = list.json.items.find((x) => x.id === 'm2')
    assert.equal(m2.source_count, 2)
    assert.equal(m2.core, true)
    const filtered = await call('/api/memory-entries?tier=core')
    assert.deepEqual(filtered.json.items.map((x) => x.id), ['m2'])
    const detail = await call('/api/memory-entries/m2')
    assert.equal(detail.status, 200)
    assert.equal(detail.json.revision_chain.length, 1)
    assert.equal(detail.json.revision_chain[0].content, '以前记作：喜欢绿茶')
    assert.equal(detail.json.change.previous.content, '以前记作：喜欢绿茶')
    assert.equal(detail.json.change.current.content, '现在改为：喜欢乌龙茶')
    assert.equal(detail.json.change.previous_redacted, false)
    assert.equal(detail.json.change.evidence_count, 1, 'only e3 is new evidence beyond the previous entry')
    assert.equal(detail.json.change.changed, true)
    assert.equal((await call('/api/memory-entries/missing')).status, 404)
  })
})

test('recall-traces are redacted; candidates have total/sort/status; timeline has kind/total/from/to', async () => {
  await withServer(async ({ store, call }) => {
    store.ensureLifecycle('default')
    store.addSubject('default', 'test')
    // candidates for total/sort
    for (const [id, status, confidence, createdAt] of [['c1', 'candidate', 0.2, 100], ['c2', 'candidate', 0.9, 200], ['c3', 'rejected', 0.9, 300]]) {
      store.addCandidate({ id, subjectId: 'default', kind: 'fact', content: '候选内容 ' + id, status, confidence, createdAt })
    }
    const cands = await call('/api/candidates?status=candidate&limit=1&offset=0&sort=confidence')
    assert.equal(cands.status, 200)
    assert.equal(cands.json.total, 2)
    assert.equal(cands.json.items.length, 1)
    assert.equal(cands.json.items[0].id, 'c2')
    assert.equal((await call('/api/candidates?status=bogus')).status, 400)
    assert.equal((await call('/api/candidates?status=rejected')).json.total, 1)

    // recall trace redaction
    const traces = createRecallTraceStore(store, { enforcePolicy: false, enforceBudget: false })
    traces.save({ id: 'recall:s1:1', sessionId: 's1', turnId: '1', turnKey: 's1:1', cue: '很私密的原话', selected: [{ id: 'e1' }], injected: [{ id: 'e1' }], checked: [{ id: 'e1', score: 0.9, tokens: 2, source_kind: 'episode' }] })
    const list = await call('/api/recall-traces?limit=10&offset=0')
    assert.equal(list.status, 200)
    assert.equal(list.json.total, 1)
    assert.equal(list.json.items[0].selected, 1)
    assert.equal(list.json.items[0].checked, 1)
    assert.equal(list.text.includes('很私密的原话'), false, 'cue text must not appear')
    assert.equal((await call('/api/recall-traces?limit=2')).json.total, 1)

    // timeline: kind filter, total and date range
    store.addDiary({ id: 'd1', subjectId: 'default', day: '2026-12-24', text: '昨天的一篇日记', createdAt: new Date(2026, 11, 24, 9).getTime() })
    store.addDiary({ id: 'd2', subjectId: 'default', day: '2026-12-25', text: '今天的一篇日记', createdAt: new Date(2026, 11, 25, 9).getTime() })
    store.addReflection({ id: 'r1', subjectId: 'default', day: '2026-12-25', text: '今天的一点反思', createdAt: new Date(2026, 11, 25, 10).getTime() })
    const diaryOnly = await call('/api/timeline?kind=diary&limit=1&offset=0')
    assert.equal(diaryOnly.json.kind, 'diary')
    assert.equal(diaryOnly.json.total, 2)
    assert.equal(diaryOnly.json.items.length, 1)
    assert.equal(diaryOnly.json.items[0].type, 'diary')
    const all = await call('/api/timeline?limit=10')
    assert.equal(all.json.total, 3)
    assert.equal(all.json.items.some((x) => x.type === 'sleep'), false, 'sleep receipts never mix into the default feed')
    const byDay = await call('/api/timeline?from=2026-12-25&to=2026-12-25&limit=10')
    assert.equal(byDay.json.total, 2)
    assert.ok(byDay.json.items.every((x) => x.type === 'reflection' || x.type === 'diary'))
    const sleepOnly = await call('/api/timeline?kind=sleep')
    assert.equal(sleepOnly.json.total, 0)
    assert.deepEqual(sleepOnly.json.items, [])
  })
})

test('restore-original correction via HTTP and embeddings rebuild lifecycle gate', async () => {
  await withServer(async ({ store, call }) => {
    store.ensureLifecycle('default')
    store.addSubject('default', 'test')
    store.appendEpisode({ id: 'e1', subjectId: 'default', content: '原始内容', sourceId: 'src1' })
    store.correctEpisode('e1', '第一次修改', { reason: 'a' })
    store.correctEpisode('e1', '第二次修改', { reason: 'b' })
    const unauth = await call('/api/memory/correction/revert', { method: 'POST', body: { id: 'e1' }, token: null })
    assert.equal(unauth.status, 401)
    const reverted = await call('/api/memory/correction/revert', { method: 'POST', body: { id: 'e1' } })
    assert.equal(reverted.status, 200)
    assert.equal(reverted.json.ok, true)
    const ep = store.getEpisode('e1')
    assert.equal(ep.content, '原始内容')
    const corrections = store.listEpisodeCorrections('e1')
    assert.equal(corrections.length, 3, 'restore appends a correction, never deletes')
    // episode without a prior correction -> 400 and no change
    store.appendEpisode({ id: 'e2', subjectId: 'default', content: '没改过', sourceId: 'src2' })
    const noCorrection = await call('/api/memory/correction/revert', { method: 'POST', body: { id: 'e2' } })
    assert.equal(noCorrection.status, 400)
    assert.equal(store.getEpisode('e2').content, '没改过')

    // rebuild: active -> queued, paused -> 409
    const queued = await call('/api/embeddings/rebuild', { method: 'POST', body: {} })
    assert.equal(queued.status, 200)
    assert.equal(queued.json.ok, true)
    assert.match(queued.json.jobId, /^embed-rebuild:/)
    store.transitionLifecycle('default', 'paused', { by: 'owner', reason: 'test' })
    const blocked = await call('/api/embeddings/rebuild', { method: 'POST', body: {} })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.json.code, 'LIFECYCLE_NOT_WRITABLE')
  })
})
