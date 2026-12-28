/**
 * agent-noise — 清理「开发子代理会话」被 capture 录成记忆的噪声。
 *
 * 断言：
 *  - classify/plan 只命中「首条是 Agent lead sent a message / tool 消息」的会话；
 *    真实用户会话不受影响；plan 不返回任何正文；
 *  - --dry-run 严格只读（文件字节不变）；
 *  - --apply 后：agent 会话 episode deleted=1 且双 FTS 已删、候选与 envelope 已删、
 *    audit_log 记 agent_capture_cleaned（仅计数）、用户会话原样、第二次 apply 为 0。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { LifeStore } from './index.mjs'
import { classifyAgentSession, planAgentCaptureCleanup, applyAgentCaptureCleanup } from './agent-noise.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, LIFE_CLI_LEASE_WAIT_MS: '50', LIFE_CLI_LEASE_TTL_MS: '5000', ...env },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      let json = null
      try { json = JSON.parse(stdout) } catch {}
      resolve({ status, stdout, stderr, json })
    })
  })
}

function sha256(path) { return createHash('sha256').update(readFileSync(path)).digest('hex') }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'life-agent-noise-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const add = (id, sessionId, seq, role, kind, content) => store.appendEpisode({
    id, subjectId: 'default', sessionId, seq, kind, role, content, createdAt: 1000 + seq,
  })
  // 两个子代理会话：一个以任务书开场，一个以工具消息开场（续跑）
  add('a1', 'agent-a', 1, 'user', 'turn_user', 'Agent lead sent a message: 任务：修 TE-A 审计问题')
  add('a2', 'agent-a', 2, 'assistant', 'turn_assistant', '已完成，测试全绿。')
  add('b1', 'agent-b', 1, 'tool', 'turn_tool', '[tool:bash #call_1] ok 列目录')
  add('b2', 'agent-b', 2, 'assistant', 'turn_assistant', 'task-52 已完成。')
  // 真实用户会话
  add('u1', 'user-1', 1, 'user', 'turn_user', '今天去公园散步了，樱花开了')
  add('u2', 'user-1', 2, 'assistant', 'turn_assistant', '听起来很惬意。')
  store.addCandidate({ id: 'c-a', subjectId: 'default', kind: 'other', content: 'agent 候选', sourceRef: 'agent-a:turn:1' })
  store.addCandidate({ id: 'c-u', subjectId: 'default', kind: 'fact', content: '用户喜欢散步', sourceRef: 'user-1:turn:1' })
  const now = 5000
  const env = store.db.prepare('INSERT INTO source_envelopes (id, source_kind, trust, sensitivity, scope, expires_at, created_at, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  env.run('se:agent-a:turn:1:user:1', 'user_direct', 'trusted_user', 'normal', 'local', null, now, '{}')
  env.run('se:agent-b:turn:1:tool:1', 'agent_derived', 'derived', 'normal', 'local', null, now, '{}')
  env.run('se:user-1:turn:1:user:1', 'user_direct', 'trusted_user', 'normal', 'local', null, now, '{}')
  store.close()
  return { dir, dbPath }
}

test('classifyAgentSession: marker / tool-first are agents, a user turn is not', () => {
  assert.equal(classifyAgentSession({ role: 'user', kind: 'turn_user', content: 'Agent lead sent a message: hi' }), true)
  assert.equal(classifyAgentSession({ role: 'tool', kind: 'turn_tool', content: '[tool:bash] ok' }), true)
  assert.equal(classifyAgentSession({ role: 'user', kind: 'turn_user', content: '今天去公园散步了' }), false)
  assert.equal(classifyAgentSession(null), false)
})

test('plan: only agent sessions, counts only, never echoes content', () => {
  const fx = fixture()
  try {
    const db = new DatabaseSync(fx.dbPath, { readOnly: true })
    try {
      const plan = planAgentCaptureCleanup(db)
      assert.deepEqual(plan.targets.map((t) => t.sessionId).sort(), ['agent-a', 'agent-b'])
      assert.deepEqual(plan.totals, { sessions: 2, episodes: 4, candidates: 1, envelopes: 2 })
      assert.equal(JSON.stringify(plan).includes('TE-A'), false)
      assert.equal(JSON.stringify(plan).includes('樱花'), false)
    } finally { db.close() }
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})

test('--dry-run is read-only; --apply cleans only the agent sessions and audits counts', async () => {
  const fx = fixture()
  try {
    const before = sha256(fx.dbPath)
    const dry = await runCli(['agent-noise', fx.dbPath, '--dry-run'])
    assert.equal(dry.status, 0, dry.stderr)
    assert.equal(dry.json.mode, 'dry-run')
    assert.deepEqual(dry.json.totals, { sessions: 2, episodes: 4, candidates: 1, envelopes: 2 })
    assert.equal(sha256(fx.dbPath), before, 'dry-run must not change the database file')
    assert.equal(dry.stdout.includes('TE-A'), false)
    assert.equal(dry.stdout.includes('樱花'), false)

    const applied = await runCli(['agent-noise', fx.dbPath, '--apply'])
    assert.equal(applied.status, 0, applied.stderr)
    assert.equal(applied.json.mode, 'apply')
    assert.equal(applied.json.episodes, 4)
    assert.equal(applied.json.candidates, 1)
    assert.equal(applied.json.envelopes, 2)
    assert.equal(applied.json.auditLogged, true)

    const store = new LifeStore(fx.dbPath, { backup: false })
    try {
      const ep = (id) => store.db.prepare('SELECT deleted FROM episodes WHERE id = ?').get(id)
      for (const id of ['a1', 'a2', 'b1', 'b2']) assert.equal(ep(id).deleted, 1, `${id} soft-deleted`)
      for (const id of ['u1', 'u2']) assert.equal(ep(id).deleted, 0, `${id} untouched`)
      for (const id of ['a1', 'a2', 'b1', 'b2']) {
        assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts WHERE episode_id = ?').get(id).n, 0, `${id} legacy FTS removed`)
        assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens WHERE episode_id = ?').get(id).n, 0, `${id} token FTS removed`)
      }
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM encoding_candidates WHERE id = ?').get('c-a').n, 0)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM encoding_candidates WHERE id = ?').get('c-u').n, 1)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM source_envelopes WHERE id = ?').get('se:agent-a:turn:1:user:1').n, 0)
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM source_envelopes WHERE id = ?').get('se:user-1:turn:1:user:1').n, 1)
      const audit = store.db.prepare("SELECT payload_json FROM audit_log WHERE event = 'agent_capture_cleaned'").get()
      assert.deepEqual(JSON.parse(audit.payload_json), { sessions: 2, episodes: 4, candidates: 1, envelopes: 2, dryRun: false })
      assert.equal(store.searchEpisodes('公园').some((r) => r.id === 'u1'), true, 'user memory still searchable')
      assert.equal(store.searchEpisodes('TE-A').some((r) => r.id === 'a1'), false, 'agent memory no longer searchable')
    } finally { store.close() }

    const again = await runCli(['agent-noise', fx.dbPath, '--apply'])
    assert.equal(again.status, 0, again.stderr)
    assert.equal(again.json.episodes, 0, 'second apply is a no-op')
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})

test('applyAgentCaptureCleanup is callable in-process and idempotent', () => {
  const fx = fixture()
  try {
    const store = new LifeStore(fx.dbPath, { backup: false })
    try {
      const first = applyAgentCaptureCleanup(store)
      assert.equal(first.sessions, 2)
      assert.equal(first.episodes, 4)
      const second = applyAgentCaptureCleanup(store)
      assert.equal(second.sessions, 0)
      assert.equal(second.auditLogged, false)
    } finally { store.close() }
  } finally { rmSync(fx.dir, { recursive: true, force: true }) }
})
