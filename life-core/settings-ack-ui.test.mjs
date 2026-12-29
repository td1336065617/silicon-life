/**
 * v2.31.0 — 3210 设置页：点「我知道了 / 同意」后提示必须真的收起。
 *
 * 根因：页面 CSS 里 `.notice{...;display:block}`（另有 .form-grid{display:grid}、
 * .badge{display:inline-block}）是作者样式，比 UA 的 `[hidden]{display:none}`
 * 优先级高，所以 JS 设 `notice.hidden = true` 之后元素照样显示。
 * 修法：在样式表末尾加全局 `[hidden]{display:none !important}`。
 *
 * 这里锁三件事：
 *   1) 页面 CSS 里必须有 [hidden] 规则，而且在 .notice{display:block} 之后；
 *   2) context 的 ack 之后 GET /api/settings 的 noticeSeen 真的是 true（不是只回 200）；
 *   3) backgroundModel 的 acknowledge-only 之后 noticeSeenAt 真的有值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-settings-ack-test-token-2026'

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-ack-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  const raw = (path) => fetch(base + path)
  try {
    return await fn({ call, raw, store, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('v2.31: 3210 CSS — [hidden] rule exists and comes after .notice{display:block}', async () => {
  await withServer(async ({ raw }) => {
    const html = await (await raw('/')).text()
    const noticeIdx = html.indexOf('.notice{')
    const hiddenIdx = html.indexOf('[hidden]{display:none !important}')
    assert.ok(noticeIdx >= 0, '.notice rule present')
    assert.match(html.slice(noticeIdx, noticeIdx + 300), /display:block/, 'the overriding display rule is the root cause')
    assert.ok(hiddenIdx >= 0, 'global [hidden] rule present')
    assert.ok(hiddenIdx > noticeIdx, '[hidden] must come after .notice so it wins')
  })
})

test('v2.31: context acknowledge flips noticeSeen for real (3210 /api/settings)', async () => {
  await withServer(async ({ call }) => {
    const before = await call('/api/settings')
    assert.equal(before.status, 200)
    assert.equal(before.json.context.noticeSeen, false, 'fresh state: notice not yet acknowledged')
    const ack = await call('/api/settings/context', { method: 'POST', body: { acknowledgeNotice: true } })
    assert.equal(ack.status, 200, ack.text)
    assert.equal(ack.json.context.noticeSeen, true, 'the ack response must report the new state')
    const after = await call('/api/settings')
    assert.equal(after.json.context.noticeSeen, true, 'refetch must still see it acknowledged (the notice stays hidden)')
  })
})

test('v2.31: background-model acknowledge-only records noticeSeenAt', async () => {
  await withServer(async ({ call }) => {
    const before = await call('/api/settings')
    assert.equal(before.json.backgroundModel.noticeSeenAt, null)
    const ack = await call('/api/settings/background-model', { method: 'POST', body: { acknowledgeNotice: true } })
    assert.equal(ack.status, 200, ack.text)
    assert.ok(Number(ack.json.backgroundModel.noticeSeenAt) > 0, 'noticeSeenAt recorded')
    const after = await call('/api/settings')
    assert.ok(Number(after.json.backgroundModel.noticeSeenAt) > 0, 'refetch carries noticeSeenAt')
  })
})
