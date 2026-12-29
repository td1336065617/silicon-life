/**
 * v2.65.0：QQ 发送者识别改走 qqbot model-prefs.json（qqbot 0.5.6 的 turn-meta 恒空）。
 * 覆盖：sessionKey 解析、sessionId → c2c openid、群聊不当发送者、坏文件不抛、
 * recent-speaker 从 prefs + session 目录 mtime 选最近活跃 c2c。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DSH_SESSIONS_ENV, QQBOT_PREFS_ENV, parseQqbotSessionKey,
  qqbotPrefsPath, recentQqbotC2cSpeaker, resolveQqbotPrefsSpeaker,
} from './qqbot-prefs.mjs'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-v265-test-token'
const SESSION_ID = 'session-728d929f-47d8-4f27-b2c6-165cac5ed534'
const OPENID = '52966494F7651F3C8ACF1ECEE2AB5E01'

function tempPrefs(t, data) {
  const dir = mkdtempSync(join(tmpdir(), 'life-v265-prefs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'model-prefs.json')
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
  return path
}

test('v2.65.0: parseQqbotSessionKey 只认 qqbot:<appId>:<scope>:<peerId>', () => {
  assert.deepEqual(parseQqbotSessionKey(`qqbot:1906852185:c2c:${OPENID}`), { appId: '1906852185', scope: 'c2c', peerId: OPENID })
  assert.deepEqual(parseQqbotSessionKey('qqbot:1906852185:group:GROUP1'), { appId: '1906852185', scope: 'group', peerId: 'GROUP1' })
  assert.equal(parseQqbotSessionKey(`other:1906852185:c2c:${OPENID}`), null)
  assert.equal(parseQqbotSessionKey('qqbot:1906852185:c2c:'), null)
  assert.equal(parseQqbotSessionKey('qqbot:only-two'), null)
  assert.equal(parseQqbotSessionKey(null), null)
})

test('v2.65.0: resolveQqbotPrefsSpeaker 按 sessionId 反查 c2c openid（群聊不认）', (t) => {
  const prefsPath = tempPrefs(t, {
    overrides: {},
    sessionIds: {
      [`qqbot:1906852185:c2c:${OPENID}`]: SESSION_ID,
      'qqbot:1906852185:group:GROUP-1': 'session-group-1',
    },
    presets: {},
  })
  assert.deepEqual(resolveQqbotPrefsSpeaker(SESSION_ID, prefsPath), {
    id: OPENID, name: '', source: 'qqbot-prefs-c2c',
  })
  assert.equal(resolveQqbotPrefsSpeaker('session-group-1', prefsPath), null, 'group peerId is the group, not the speaker')
  assert.equal(resolveQqbotPrefsSpeaker('session-nope', prefsPath), null)
  assert.equal(resolveQqbotPrefsSpeaker('', prefsPath), null)
})

test('v2.65.0: prefs 缺失/坏 JSON/非 qqbot key 都返回 null 不抛', (t) => {
  const bad = tempPrefs(t, '{not json')
  const empty = tempPrefs(t, { sessionIds: { 'some-other-plugin:c2c:x': 'session-x' } })
  assert.equal(resolveQqbotPrefsSpeaker(SESSION_ID, bad), null)
  assert.equal(resolveQqbotPrefsSpeaker('session-x', empty), null)
  assert.equal(resolveQqbotPrefsSpeaker(SESSION_ID, join(tmpdir(), 'life-v265-no-such-file.json')), null)
})

test('v2.65.0: qqbotPrefsPath 支持 QQBOT_PREFS 覆盖；默认指向 ~/.dsh-qqbot/model-prefs.json', () => {
  assert.equal(qqbotPrefsPath({ [QQBOT_PREFS_ENV]: '/tmp/x.json' }), '/tmp/x.json')
  assert.equal(qqbotPrefsPath({}), join(process.env.HOME || '', '.dsh-qqbot', 'model-prefs.json'))
})

test('v2.65.0: recentQqbotC2cSpeaker 用 session 目录 mtime 选最近活跃私聊', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v265-sessions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const prefsPath = tempPrefs(t, {
    sessionIds: {
      'qqbot:1:c2c:OLDER': 'session-old',
      [`qqbot:1:c2c:${OPENID}`]: 'session-new',
      'qqbot:1:group:GROUP': 'session-group',
    },
  })
  const oldFile = join(dir, 'ws-a', 'session-old', 'session.v4.jsonl.zstd')
  const newFile = join(dir, 'ws-b', 'session-new', 'session.v4.jsonl.zstd')
  const groupFile = join(dir, 'ws-c', 'session-group', 'session.v4.jsonl.zstd')
  for (const f of [oldFile, newFile, groupFile]) { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, 'x') }
  const now = Date.now() / 1000
  utimesSync(oldFile, now - 3600, now - 3600)
  utimesSync(newFile, now - 60, now - 60)
  utimesSync(groupFile, now, now) // group is newest but must be ignored

  const recent = recentQqbotC2cSpeaker({ prefsPath, sessionsRoot: dir })
  assert.equal(recent?.externalId, OPENID)
  assert.equal(recent?.source, 'qqbot-prefs-c2c')
  assert.equal(typeof recent?.at, 'number')
  assert.equal(recent?.displayName, '')
})

test('v2.65.0: recentQqbotC2cSpeaker 没有可观测的 session 目录时，单个 c2c 可用、多个歧义返回 null', (t) => {
  const one = tempPrefs(t, { sessionIds: { [`qqbot:1:c2c:${OPENID}`]: SESSION_ID } })
  const r1 = recentQqbotC2cSpeaker({ prefsPath: one, sessionsRoot: join(tmpdir(), 'life-v265-no-such-sessions') })
  assert.equal(r1?.externalId, OPENID)
  assert.equal(r1?.at, null)

  const two = tempPrefs(t, {
    sessionIds: { 'qqbot:1:c2c:A': 'session-a', 'qqbot:1:c2c:B': 'session-b' },
  })
  assert.equal(recentQqbotC2cSpeaker({ prefsPath: two, sessionsRoot: join(tmpdir(), 'life-v265-no-such-sessions') }), null)
  assert.equal(recentQqbotC2cSpeaker({ prefsPath: join(tmpdir(), 'life-v265-missing.json'), sessionsRoot: tmpdir() }), null)
})

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-v265-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.ensureIdentityContract('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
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

test('v2.65.0: /api/people/recent-speaker 没事件时回落到 model-prefs（带 source）；有事件时事件优先', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-v265-recent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const prefsPath = join(dir, 'model-prefs.json')
  writeFileSync(prefsPath, JSON.stringify({ sessionIds: { [`qqbot:1906852185:c2c:${OPENID}`]: SESSION_ID } }))
  const sessionsRoot = join(dir, 'sessions')
  const sessionFile = join(sessionsRoot, 'ws', SESSION_ID, 'session.v4.jsonl.zstd')
  mkdirSync(join(sessionFile, '..'), { recursive: true })
  writeFileSync(sessionFile, 'x')
  const eventsLog = join(dir, 'events.ndjson')

  const prevPrefs = process.env[QQBOT_PREFS_ENV]
  const prevSessions = process.env[DSH_SESSIONS_ENV]
  const prevEvents = process.env.LIFE_EVENTS_LOG
  process.env[QQBOT_PREFS_ENV] = prefsPath
  process.env[DSH_SESSIONS_ENV] = sessionsRoot
  process.env.LIFE_EVENTS_LOG = eventsLog
  t.after(() => {
    for (const [k, v] of [[QQBOT_PREFS_ENV, prevPrefs], [DSH_SESSIONS_ENV, prevSessions], ['LIFE_EVENTS_LOG', prevEvents]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  })

  await withServer(async ({ call }) => {
    const fallback = await call('/api/people/recent-speaker')
    assert.equal(fallback.status, 200)
    assert.equal(fallback.json.externalId, OPENID)
    assert.equal(fallback.json.source, 'qqbot-prefs-c2c')
    assert.equal(typeof fallback.json.at, 'number')

    writeFileSync(eventsLog, JSON.stringify({
      ts: 100, kind: 'capture/speaker-detected', source: 'qqbot-prefs-c2c', outcome: 'owner',
      externalId: 'openid-from-event', displayName: '用户',
    }) + '\n')
    const fromEvents = await call('/api/people/recent-speaker')
    assert.equal(fromEvents.json.externalId, 'openid-from-event', 'events win when present')
    assert.equal(fromEvents.json.displayName, '用户')
    assert.equal(fromEvents.json.at, 100)
  })
})

test('v2.65.0 审计 P1-2: 3210 页面认领按钮的 split 正则不会把 32 位 openid 切碎', async () => {
  await withServer(async ({ call }) => {
    const res = await call('/')
    assert.equal(res.status, 200)
    const m = /botOpenIds\.value\.split\((\/.*?\/)\)/.exec(res.text)
    assert.ok(m, 'claim button split regex must be present in the served page')
    assert.equal(m[1].includes('\\\\uFF0C'), false, 'served page must not contain double-escaped \\uFF0C (would split on letters)')
    const re = new Function('return ' + m[1])()
    const openid = '52966494F7651F3C8ACF1ECEE2AB5E01'
    assert.deepEqual(openid.split(re), [openid])
    assert.deepEqual('A, B，C；D;E\nF'.split(re).map((s) => s.trim()), ['A', 'B', 'C', 'D', 'E', 'F'])
  })
})
