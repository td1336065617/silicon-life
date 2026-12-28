/**
 * v2.14.0 记忆卫生：分类（tool_role / host_noise / 真消息）、plan 计数、apply 软删+候选+audit、幂等。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { planMemoryHygiene, applyMemoryHygiene, classifyHygieneEpisode } from './memory-hygiene.mjs'

function makeStore() {
  const store = new LifeStore(':memory:', { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return store
}

function ep(store, { id, role = 'user', kind = 'turn_user', content, seq = 1, createdAt = 1000 }) {
  store.appendEpisode({ id, subjectId: 'default', sessionId: 's1', turnId: 't1', seq, kind, role, content, sourceId: null, createdAt })
}

test('classify: tool role/kind → tool_role; host chatter → host_noise; real user/assistant kept', () => {
  assert.equal(classifyHygieneEpisode({ role: 'tool', kind: 'turn_tool', content: '[tool:bash] ok' }), 'tool_role')
  assert.equal(classifyHygieneEpisode({ role: 'user', kind: 'turn_tool_summary', content: 'x' }), 'tool_role')
  assert.equal(classifyHygieneEpisode({ role: 'user', kind: 'turn_user', content: 'Agent Teams is available in this session.\n\n…' }), 'host_noise')
  assert.equal(classifyHygieneEpisode({ role: 'user', kind: 'turn_user', content: 'Agent audit-core sent a message: 报告' }), 'host_noise')
  assert.equal(classifyHygieneEpisode({ role: 'user', kind: 'turn_user', content: 'Background subagent x finished and will do no further work unless you send it more.' }), 'host_noise')
  assert.equal(classifyHygieneEpisode({ role: 'user', kind: 'turn_user', content: '继续\n\nAgent Teams is available in this session.\n\n…' }), null)
  assert.equal(classifyHygieneEpisode({ role: 'user', kind: 'turn_user', content: '今天天气不错，出去走走' }), null)
  assert.equal(classifyHygieneEpisode({ role: 'assistant', kind: 'turn_assistant', content: '好的，记下了' }), null)
})

test('plan+apply: counts, soft-delete + candidates + audit, idempotent, mixed message kept', () => {
  const store = makeStore()
  try {
    ep(store, { id: 'tool-1', role: 'tool', kind: 'turn_tool', content: '[tool:bash #call_1] ok', seq: 2 })
    ep(store, { id: 'tool-2', role: 'tool', kind: 'turn_tool_summary', content: '[tool results beyond per-turn detail budget: 1]', seq: 3 })
    ep(store, { id: 'noise-1', role: 'user', kind: 'turn_user', content: 'Agent Teams is available in this session.\n\nx', seq: 4 })
    ep(store, { id: 'noise-2', role: 'user', kind: 'user/message', content: 'Background subagent y finished and will do no further work unless you send it more.', seq: 5 })
    ep(store, { id: 'mixed-1', role: 'user', kind: 'turn_user', content: '继续\n\nAgent Teams is available in this session.\n\nx', seq: 6 })
    ep(store, { id: 'real-1', role: 'user', kind: 'turn_user', content: '今天天气不错，出去走走', seq: 7 })
    ep(store, { id: 'asst-1', role: 'assistant', kind: 'turn_assistant', content: '好的，记下了', seq: 8 })
    store.addCandidate({ id: 'cand-1', subjectId: 'default', kind: 'fact', content: 'x', sourceRef: 'tool-1' })
    store.addCandidate({ id: 'cand-2', subjectId: 'default', kind: 'fact', content: 'y', sourceRef: 'real-1' })

    const plan = planMemoryHygiene(store.db, { subjectId: 'default' })
    assert.deepEqual(plan.totals, { tool_role: 2, host_noise: 2, total: 4 })

    const applied = applyMemoryHygiene(store, { subjectId: 'default', now: 5000 })
    assert.equal(applied.episodes, 4)
    assert.equal(applied.toolRole, 2)
    assert.equal(applied.hostNoise, 2)
    assert.equal(applied.candidates, 1, 'candidate citing a deleted episode is removed')
    assert.equal(applied.auditLogged, true)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0').get().n, 3)
    assert.ok(store.getEpisode('mixed-1') && store.getEpisode('real-1') && store.getEpisode('asst-1'))
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'memory_hygiene_cleaned'").get().n, 1)
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM encoding_candidates WHERE id = 'cand-2'").get().n, 1)
    assert.deepEqual(planMemoryHygiene(store.db, { subjectId: 'default' }).totals, { tool_role: 0, host_noise: 0, total: 0 })
    const again = applyMemoryHygiene(store, { subjectId: 'default', now: 5000 })
    assert.equal(again.episodes, 0)
    assert.equal(again.auditLogged, false)
  } finally { store.close() }
})
