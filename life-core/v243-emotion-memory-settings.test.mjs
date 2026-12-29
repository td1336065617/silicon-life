/**
 * v2.43.0 — 打开 D5（情绪→记忆权重）：
 *   1) CLI 的 episode-decay 读 ui-settings.json（默认 `<db 同目录>/ui-settings.json`
 *      或 LIFE_UI_SETTINGS；读不到/坏 JSON → null）里的 emotionMemoryBoost；
 *      env LIFE_EMOTION_MEMORY_BOOST 仍优先；--emotion-boost / --no-emotion-boost 显式覆盖。
 *   2) 3210 设置页有 emotionMemoryBoost 复选框；POST /api/settings/emotion-memory-boost
 *      存 ui-settings；GET /api/settings 返回 effective 值。
 *   3) 说明文案：只影响 episode 保留期、默认关（不写「定时生效」）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'
import { readEmotionMemorySettings, resolveEmotionMemoryBoost } from './emotion-memory.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const UI_TOKEN = 'ui-emotion-memory-test-token-2026'

function tempDir(t, prefix = 'life-v243-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runCli(args, env = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, ...env },
  })
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-v243-ui-'))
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
  try {
    return await fn({ call, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('v2.43: readEmotionMemorySettings reads ui-settings.json next to the db (or LIFE_UI_SETTINGS); missing/corrupt → null', (t) => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'life.db')
  assert.equal(readEmotionMemorySettings(dbPath, { env: {} }), null, 'missing file → null')

  writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ emotionMemoryBoost: true }))
  assert.deepEqual(readEmotionMemorySettings(dbPath, { env: {} }), { emotionMemoryBoost: true })
  assert.equal(resolveEmotionMemoryBoost(readEmotionMemorySettings(dbPath, { env: {} }), {}), true)

  writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ emotionMemoryBoost: false }))
  assert.deepEqual(readEmotionMemorySettings(dbPath, { env: {} }), { emotionMemoryBoost: false })
  assert.equal(resolveEmotionMemoryBoost(readEmotionMemorySettings(dbPath, { env: {} }), {}), false)

  writeFileSync(join(dir, 'ui-settings.json'), '{not json')
  assert.equal(readEmotionMemorySettings(dbPath, { env: {} }), null, 'corrupt JSON → null')

  const other = join(dir, 'other-settings.json')
  writeFileSync(other, JSON.stringify({ emotionMemoryBoost: true }))
  const viaEnv = readEmotionMemorySettings(dbPath, { env: { LIFE_UI_SETTINGS: other } })
  assert.deepEqual(viaEnv, { emotionMemoryBoost: true }, 'LIFE_UI_SETTINGS overrides the default path')

  // env beats settings in resolveEmotionMemoryBoost
  assert.equal(resolveEmotionMemoryBoost({ emotionMemoryBoost: true }, { LIFE_EMOTION_MEMORY_BOOST: '0' }), false)
})

test('v2.43: CLI episode-decay reads emotionMemoryBoost from ui-settings.json; env/--no-emotion-boost override', (t) => {
  const dir = tempDir(t)
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.close()
  const cliBase = ['episode-decay', dbPath, '--dry-run']

  // no settings → off
  let res = runCli(cliBase, { LIFE_EMOTION_MEMORY_BOOST: '' })
  assert.equal(res.code, 0, res.stderr)
  let out = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.equal(out.emotionBoost, false, '默认关')

  // ui-settings true → on (this is the settings path that v2.41 never wired)
  writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ emotionMemoryBoost: true }))
  res = runCli(cliBase, { LIFE_EMOTION_MEMORY_BOOST: '' })
  assert.equal(res.code, 0, res.stderr)
  out = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.equal(out.emotionBoost, true, 'settings.emotionMemoryBoost=true → on')

  // env 0 overrides settings true
  res = runCli(cliBase, { LIFE_EMOTION_MEMORY_BOOST: '0' })
  assert.equal(res.code, 0, res.stderr)
  out = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.equal(out.emotionBoost, false, 'env 优先')

  // --emotion-boost overrides settings false
  writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ emotionMemoryBoost: false }))
  res = runCli([...cliBase, '--emotion-boost'], { LIFE_EMOTION_MEMORY_BOOST: '' })
  assert.equal(res.code, 0, res.stderr)
  out = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.equal(out.emotionBoost, true, '--emotion-boost 显式开')

  // --no-emotion-boost overrides settings true
  writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ emotionMemoryBoost: true }))
  res = runCli([...cliBase, '--no-emotion-boost'], { LIFE_EMOTION_MEMORY_BOOST: '' })
  assert.equal(res.code, 0, res.stderr)
  out = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.equal(out.emotionBoost, false, '--no-emotion-boost 显式关')
})

test('v2.43: 3210 has the emotionMemoryBoost checkbox + endpoint; GET/POST round-trip; copy says retention-only and default off', async () => {
  await withServer(async ({ call }) => {
    const page = await call('/')
    const txt = page.text
    assert.ok(txt.includes('id="emotionMemoryBoost"'), '页面有 emotionMemoryBoost 复选框')
    assert.ok(txt.includes('情绪增强记忆'), 'zh 文案在页面上（嵌入词典或 SSR）')
    assert.ok(txt.includes('只影响 episode 的保留期'), '说明写着只影响 episode 保留期')

    const settings0 = await call('/api/settings')
    assert.equal(settings0.json.emotionMemoryBoost, false, '默认关')

    const bad = await call('/api/settings/emotion-memory-boost', { method: 'POST', body: { enabled: 'yes' } })
    assert.equal(bad.status, 400, '非布尔 → 400')

    const on = await call('/api/settings/emotion-memory-boost', { method: 'POST', body: { enabled: true } })
    assert.equal(on.status, 200)
    assert.equal(on.json.emotionMemoryBoost, true)

    const settings1 = await call('/api/settings')
    assert.equal(settings1.json.emotionMemoryBoost, true, 'GET /api/settings 返回 true')

    const off = await call('/api/settings/emotion-memory-boost', { method: 'POST', body: { enabled: false } })
    assert.equal(off.json.emotionMemoryBoost, false)
  })
})
