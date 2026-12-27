import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import {
  DEFAULT_POLICY, localDay, shiftDay, diaryIdFor, reflectionIdFor,
  planDiaryWindow, validateDiary, writeDiaryForWindow,
  planReflection, runReflection, runDiaryPolicy,
} from './diary-policy.mjs'

const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime()

function seedEpisodes(store, subjectId, rows) {
  for (const row of rows) {
    store.appendEpisode({
      id: row.id, subjectId, sessionId: row.sessionId ?? null, turnId: row.turnId ?? null,
      content: row.content ?? `内容 ${row.id}`, createdAt: row.createdAt, sourceId: row.sourceId ?? null,
      kind: row.kind ?? 'message', role: row.role ?? 'user',
    })
  }
}

// Deterministic real-shaped idle window: one session, a small gap between
// consecutive episodes, and episode ids shaped like the live database's.
function buildIdleRows({ count, start, sessionId, stepMs = 30_000 }) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${sessionId}:${10000 + i}`,
    sessionId,
    createdAt: start + i * stepMs,
    content: `用户：第 ${10000 + i} 条，先验证来源再谈反思。`,
  }))
}

function countCovered(store, subjectId) {
  const covered = new Set()
  for (const diary of store.listDiaries(subjectId)) {
    for (const ref of JSON.parse(diary.source_refs_json ?? '[]')) covered.add(ref)
  }
  return covered
}

function seedRelationship(store, { id, subjectId, target, summary, evidenceRefs = [] }) {
  store.db.prepare(`INSERT INTO relationships (id, subject_id, target, summary, evidence_refs_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, subjectId, target, summary, JSON.stringify(evidenceRefs), Date.now())
}

function readRelationship(store, id) {
  return store.db.prepare('SELECT * FROM relationships WHERE id = ?').get(id)
}

function reflectionFixture({ model, day, episodes, diaries, now }) {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  seedEpisodes(store, 'u1', episodes)
  for (const diary of diaries) {
    store.addDiary({ id: diary.id, subjectId: 'u1', day: diary.day ?? day, text: diary.text ?? '我记下了一些事。', sourceRefs: diary.sourceRefs ?? [], createdAt: now - 3_600_000 })
  }
  return store
}

test('diary windows: session end and idle gap are separate from a daily rhythm', () => {
  const t = at(2026, 3, 10, 10, 0)
  const episodes = [
    { id: 'e1', session_id: 's1', created_at: t },
    { id: 'e2', session_id: 's1', created_at: t + 60_000 },
    { id: 'e3', session_id: 's2', created_at: t + 3_600_000 },
  ]
  const policy = { idleMs: 10 * 60 * 1000 }

  const session = planDiaryWindow({
    subjectId: 'u1', now: t + 120_000, episodes, sessionEnded: true, sessionId: 's1', policy,
  })
  assert.equal(session.due, true)
  assert.equal(session.kind, 'session')
  assert.equal(session.id, 'diary:u1:session:s1')
  assert.deepEqual(session.episodeIds, ['e1', 'e2'])
  assert.equal(session.day, '2026-03-10')

  // A second session in the same day gets its own id, not one shared daily diary.
  const session2 = planDiaryWindow({
    subjectId: 'u1', now: t + 3_900_000, episodes, sessionEnded: true, sessionId: 's2', policy,
  })
  assert.equal(session2.due, true)
  assert.equal(session2.id, 'diary:u1:session:s2')
  assert.notEqual(session2.id, session.id)
  assert.deepEqual(session2.episodeIds, ['e3'])

  // Not due while the idle gap is still open; the window is only the first session.
  const waiting = planDiaryWindow({ subjectId: 'u1', now: t + 60_000 + 5 * 60_000, episodes, policy })
  assert.equal(waiting.due, false)
  assert.equal(waiting.reason, 'idle_wait')
  assert.equal(waiting.dueAt, t + 60_000 + 10 * 60_000)
  assert.deepEqual(waiting.episodeIds, ['e1', 'e2'])

  const idle = planDiaryWindow({ subjectId: 'u1', now: t + 60_000 + 10 * 60_000, episodes, policy })
  assert.equal(idle.due, true)
  assert.equal(idle.kind, 'idle')
  assert.equal(idle.id, `diary:u1:idle:${t}`)
  assert.deepEqual(idle.episodeIds, ['e1', 'e2'])

  // Already written window is never planned twice.
  const existing = [{ id: session.id, source_refs_json: JSON.stringify(['e1', 'e2']) }]
  const again = planDiaryWindow({
    subjectId: 'u1', now: t + 120_000, episodes, existingDiaries: existing,
    sessionEnded: true, sessionId: 's1', policy,
  })
  assert.equal(again.due, false)
  assert.equal(again.reason, 'already_written')
})

test('diary validation: first person, sourced, selective, no attachment bait', () => {
  const episodes = [
    { id: 'e1', content: '用户说下周三之前必须完成全部交付并且不能有任何遗漏，我有点担心来不及。' },
  ]
  const good = validateDiary({
    text: '今天和用户聊了项目进度，我记下他对截止时间的担心，也提醒自己别把话说满。',
    episodes, sourceRefs: ['e1'],
  })
  assert.equal(good.ok, true, JSON.stringify(good.issues))

  const notFirstPerson = validateDiary({ text: '今天聊了项目进度。', episodes, sourceRefs: ['e1'] })
  assert.equal(notFirstPerson.ok, false)
  assert.ok(notFirstPerson.issues.some((i) => i.code === 'not_first_person'))

  const verbatim = validateDiary({
    text: '我记录：用户说下周三之前必须完成全部交付并且不能有任何遗漏，我有点担心来不及。',
    episodes, sourceRefs: ['e1'],
  })
  assert.equal(verbatim.ok, false)
  assert.ok(verbatim.issues.some((i) => i.code === 'verbatim_copy'))

  const noSource = validateDiary({ text: '我今天想了想。', episodes, sourceRefs: [] })
  assert.ok(noSource.issues.some((i) => i.code === 'no_source'))

  const unknown = validateDiary({ text: '我今天想了想。', episodes, sourceRefs: ['e9'] })
  assert.ok(unknown.issues.some((i) => i.code === 'unknown_source'))

  const attachment = validateDiary({
    text: '我不想离开你，我离不开你，我想永远陪着你。', episodes, sourceRefs: ['e1'],
  })
  assert.ok(attachment.issues.some((i) => i.code === 'attachment_language'))

  const guilt = validateDiary({ text: '都是我的错，我让你失望了。', episodes, sourceRefs: ['e1'] })
  assert.ok(guilt.issues.some((i) => i.code === 'guilt_language'))

  const tooLong = validateDiary({ text: `我${'啊'.repeat(500)}`, episodes, sourceRefs: ['e1'] })
  assert.ok(tooLong.issues.some((i) => i.code === 'too_long'))
})

test('writeDiaryForWindow is idempotent, rejects bad output, and excludes local_only sources', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  const t = at(2026, 3, 10, 10, 0)
  seedEpisodes(store, 'u1', [
    { id: 'e1', sessionId: 's1', createdAt: t, content: '用户：先保证来源，再谈频率。' },
    { id: 'e2', sessionId: 's1', createdAt: t + 60_000, content: '用户：日记不要每轮都写。' },
  ])
  let calls = 0
  let nextText = '今天和用户聊了日记的触发频率，我记下两点：先保证来源，再谈节奏。'
  const model = {
    async writeDiary() { calls += 1; return nextText },
  }
  const plan = planDiaryWindow({
    subjectId: 'u1', now: t + 120_000, episodes: store.listEpisodes('u1'),
    sessionEnded: true, sessionId: 's1', policy: { idleMs: 10 * 60 * 1000 },
  })
  const first = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan, now: t + 120_000 })
  assert.equal(first.written, true)
  assert.equal(calls, 1)
  assert.equal(store.count('diary_entries'), 1)
  const row = store.listDiaries('u1')[0]
  assert.equal(row.id, 'diary:u1:session:s1')
  assert.deepEqual(JSON.parse(row.source_refs_json), ['e1', 'e2'])

  const again = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan, now: t + 130_000 })
  assert.equal(again.written, false)
  assert.equal(again.reason, 'already_written')
  assert.equal(calls, 1)
  assert.equal(store.count('diary_entries'), 1)

  // Bad output is not persisted and can be retried with the same plan.
  seedEpisodes(store, 'u1', [{ id: 'e3', sessionId: 's2', createdAt: t + 3_600_000, content: '用户：明天再聊。' }])
  const plan2 = planDiaryWindow({
    subjectId: 'u1', now: t + 3_700_000, episodes: store.listEpisodes('u1'),
    sessionEnded: true, sessionId: 's2',
  })
  nextText = '今天聊了很多。'
  const bad = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan: plan2, now: t + 3_700_000 })
  assert.equal(bad.written, false)
  assert.equal(bad.reason, 'validation_failed')
  assert.ok(bad.issues.some((i) => i.code === 'not_first_person'))
  assert.equal(store.count('diary_entries'), 1)
  nextText = '我记下用户说明天再聊，今天先到这里。'
  const retried = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan: plan2, now: t + 3_800_000 })
  assert.equal(retried.written, true)
  assert.equal(store.count('diary_entries'), 2)

  // local_only source is never sent to the diary model.
  store.addSource({ id: 'src-local', sourceKind: 'user', trust: 'trusted', sensitivity: 'local_only' })
  seedEpisodes(store, 'u1', [
    { id: 'e4', sessionId: 's3', createdAt: t + 7_200_000, content: '秘密', sourceId: 'src-local' },
  ])
  const plan3 = planDiaryWindow({
    subjectId: 'u1', now: t + 7_300_000, episodes: store.listEpisodes('u1'),
    sessionEnded: true, sessionId: 's3',
  })
  const before = calls
  const blocked = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan: plan3, now: t + 7_300_000 })
  assert.equal(blocked.written, false)
  assert.equal(blocked.reason, 'no_allowed_episodes')
  assert.equal(calls, before)
  assert.equal(store.count('diary_entries'), 2)
  store.close()
})

test('reflection: a single conflict never rewrites a relationship; two independent new sources may', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  let calls = 0
  const model = {
    async reflect() {
      calls += 1
      return {
        text: '安静时想起今天和用户的两次对话。',
        selfState: '',
        diff: {},
        relationships: [{
          target: 'alice', summary: '和用户相处变得紧张', change: 'conflict', evidence: ['d1'],
        }],
      }
    },
  }
  const store = reflectionFixture({
    model, day, now: at(2026, 3, 9, 23, 30),
    episodes: [
      { id: 'e1', createdAt: at(2026, 3, 9, 9, 0), content: '用户说他喜欢安静。' },
      { id: 'e2', createdAt: at(2026, 3, 9, 10, 0), content: '用户说周末想爬山。' },
    ],
    diaries: [
      { id: 'd1', day, text: '我记下用户喜欢安静。', sourceRefs: ['e1'] },
      { id: 'd2', day, text: '我记下用户周末想爬山。', sourceRefs: ['e2'] },
    ],
  })
  seedRelationship(store, { id: 'rel:u1:alice', subjectId: 'u1', target: 'alice', summary: '和用户相处轻松', evidenceRefs: ['e0'] })

  const result = await runReflection({ store, model, subjectId: 'u1', day, now: at(2026, 3, 9, 23, 30) })
  assert.equal(result.reflected, true)
  assert.equal(result.stateChanged, false)
  assert.equal(store.count('self_state_versions'), 0)
  assert.equal(result.relationshipDecisions[0].action, 'rejected')
  assert.equal(result.relationshipDecisions[0].reason, 'single_conflict')
  assert.equal(JSON.parse(readRelationship(store, 'rel:u1:alice').evidence_refs_json).join(','), 'e0')
  assert.equal(readRelationship(store, 'rel:u1:alice').summary, '和用户相处轻松')

  // Same day again: idempotent, no second model call, no second reflection.
  const again = await runReflection({ store, model, subjectId: 'u1', day, now: at(2026, 3, 9, 23, 40) })
  assert.equal(again.reflected, false)
  assert.equal(again.reason, 'already_reflected')
  assert.equal(calls, 1)
  assert.equal(store.count('reflections'), 1)

  // A diary and the episode it was derived from are not independent sources.
  const store2 = reflectionFixture({
    model, day, now: at(2026, 3, 9, 23, 30),
    episodes: [
      { id: 'e1', createdAt: at(2026, 3, 9, 9, 0), content: '用户说他喜欢安静。' },
      { id: 'e2', createdAt: at(2026, 3, 9, 10, 0), content: '用户说周末想爬山。' },
    ],
    diaries: [
      { id: 'd1', day, text: '我记下用户喜欢安静。', sourceRefs: ['e1'] },
      { id: 'd2', day, text: '我记下用户周末想爬山。', sourceRefs: ['e2'] },
    ],
  })
  seedRelationship(store2, { id: 'rel:u1:alice', subjectId: 'u1', target: 'alice', summary: '和用户相处轻松', evidenceRefs: ['e0'] })
  const overlapModel = {
    async reflect() {
      return {
        text: '同一件事被日记和原话各说了一遍。', selfState: '', diff: {},
        relationships: [{ target: 'alice', summary: '和用户相处紧张', change: 'conflict', evidence: ['d1', 'e1'] }],
      }
    },
  }
  const overlap = await runReflection({ store: store2, model: overlapModel, subjectId: 'u1', day, now: at(2026, 3, 9, 23, 30) })
  assert.equal(overlap.relationshipDecisions[0].action, 'rejected')
  assert.equal(overlap.relationshipDecisions[0].reason, 'single_conflict')
  assert.equal(readRelationship(store2, 'rel:u1:alice').summary, '和用户相处轻松')

  // Two independent new sources (two diaries tracing to different episodes) rewrite it.
  const twoModel = {
    async reflect() {
      return {
        text: '两次独立的对话都指向同一个变化。', selfState: '', diff: {},
        relationships: [{ target: 'alice', summary: '和用户相处变得紧张', change: 'conflict', evidence: ['d1', 'd2'] }],
      }
    },
  }
  const store3 = reflectionFixture({
    model, day, now: at(2026, 3, 9, 23, 30),
    episodes: [
      { id: 'e1', createdAt: at(2026, 3, 9, 9, 0), content: '用户说他喜欢安静。' },
      { id: 'e2', createdAt: at(2026, 3, 9, 10, 0), content: '用户说周末想爬山。' },
    ],
    diaries: [
      { id: 'd1', day, text: '我记下用户喜欢安静。', sourceRefs: ['e1'] },
      { id: 'd2', day, text: '我记下用户周末想爬山。', sourceRefs: ['e2'] },
    ],
  })
  seedRelationship(store3, { id: 'rel:u1:alice', subjectId: 'u1', target: 'alice', summary: '和用户相处轻松', evidenceRefs: ['e0'] })
  const reclaimed = await runReflection({ store: store3, model: twoModel, subjectId: 'u1', day, now: at(2026, 3, 9, 23, 30) })
  assert.equal(reclaimed.relationshipDecisions[0].action, 'updated')
  assert.equal(readRelationship(store3, 'rel:u1:alice').summary, '和用户相处变得紧张')
  const evidence = JSON.parse(readRelationship(store3, 'rel:u1:alice').evidence_refs_json)
  assert.deepEqual(evidence.sort(), ['d1', 'd2', 'e0'].sort())
  assert.equal(store3.count('self_state_versions'), 0)
  store.close()
  store2.close()
  store3.close()
})

test('reflection: unsourced or fabricated self-state changes are rejected, sourced ones recorded with diff', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  const episodes = [{ id: 'e1', createdAt: t, content: '用户说下周要去北京出差。' }]
  const diaries = [{ id: 'd1', day, text: '我记下用户下周要去北京。', sourceRefs: ['e1'] }]
  const now = at(2026, 3, 9, 23, 30)

  const unsourcedStore = reflectionFixture({ model: null, day, now, episodes, diaries })
  const unsourced = await runReflection({
    store: unsourcedStore, subjectId: 'u1', day, now,
    model: {
      async reflect() {
        return {
          text: '我觉得自己更依赖用户了。', selfState: '我变得更依赖用户。',
          diff: { attachment: 1 }, evidence: [], relationships: [],
        }
      },
    },
  })
  assert.equal(unsourced.reflected, true)
  assert.equal(unsourced.stateChanged, false)
  assert.equal(unsourced.afterState, '')
  assert.equal(unsourcedStore.count('self_state_versions'), 0)
  assert.equal(unsourced.rejected[0].reason, 'unsourced_change')
  assert.equal(unsourced.rejected[0].droppedDiff.attachment, 1)
  assert.equal(unsourcedStore.listReflections('u1')[0].after_state, '')

  const fabricatedStore = reflectionFixture({ model: null, day, now, episodes, diaries })
  const fabricated = await runReflection({
    store: fabricatedStore, subjectId: 'u1', day, now,
    model: {
      async reflect() {
        return {
          text: '我编了一条来源。', selfState: '我变了。', diff: {},
          evidence: ['ghost-id'], relationships: [],
        }
      },
    },
  })
  assert.equal(fabricated.stateChanged, false)
  assert.equal(fabricated.rejected[0].reason, 'invalid_evidence')
  assert.equal(fabricatedStore.count('self_state_versions'), 0)

  const sourcedStore = reflectionFixture({ model: null, day, now, episodes, diaries })
  const sourced = await runReflection({
    store: sourcedStore, subjectId: 'u1', day, now,
    model: {
      async reflect() {
        return {
          text: '我记下用户下周要去北京，这件事需要留到后面确认。',
          selfState: '我记着用户下周要去北京，之后可以问一句行程。',
          diff: { focus: '用户下周行程' }, evidence: ['d1'], relationships: [],
        }
      },
    },
  })
  assert.equal(sourced.reflected, true)
  assert.equal(sourced.stateChanged, true)
  assert.equal(sourced.selfStateVersion, 1)
  assert.equal(sourcedStore.count('self_state_versions'), 1)
  assert.equal(sourcedStore.listReflections('u1')[0].before_state, '')
  assert.equal(sourcedStore.listReflections('u1')[0].after_state, sourced.afterState)
  const state = sourcedStore.latestSelfState('u1')
  assert.equal(state.version, 1)
  const diff = JSON.parse(state.diff_json)
  assert.deepEqual(diff.selfState, { before: '', after: state.text })
  assert.equal(diff.focus, '用户下周行程')
  assert.deepEqual(diff.evidence, [{ ref: 'd1', kind: 'diary' }])
  assert.equal(sourcedStore.listAudit('u1').some((row) => row.event === 'reflection'), true)

  // Second day: version increments and the previous state is the before-state.
  const nextDay = shiftDay(day, 1)
  seedEpisodes(sourcedStore, 'u1', [{ id: 'e2', createdAt: at(2026, 3, 10, 9, 0), content: '用户说行程改了。' }])
  sourcedStore.addDiary({ id: 'd2', subjectId: 'u1', day: nextDay, text: '我记下用户行程改了。', sourceRefs: ['e2'] })
  const second = await runReflection({
    store: sourcedStore, subjectId: 'u1', day: nextDay, now: at(2026, 3, 10, 23, 30),
    model: {
      async reflect(input) {
        assert.equal(input.previousState, sourced.afterState)
        return {
          text: '行程变了。', selfState: '我记着用户下周行程有变，等确认后再问。',
          diff: {}, evidence: ['d2'], relationships: [],
        }
      },
    },
  })
  assert.equal(second.stateChanged, true)
  assert.equal(second.selfStateVersion, 2)
  assert.equal(sourcedStore.count('self_state_versions'), 2)
  assert.equal(JSON.parse(sourcedStore.latestSelfState('u1').diff_json).selfState.before, sourced.afterState)
  unsourcedStore.close()
  fabricatedStore.close()
  sourcedStore.close()
})

test('reflection: unknown relationship evidence and no material never cause an invented record', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  const now = at(2026, 3, 9, 23, 30)
  const store = reflectionFixture({
    model: null, day, now,
    episodes: [{ id: 'e1', createdAt: t, content: '用户说他喜欢猫。' }],
    diaries: [{ id: 'd1', day, text: '我记下用户喜欢猫。', sourceRefs: ['e1'] }],
  })
  const result = await runReflection({
    store, subjectId: 'u1', day, now,
    model: {
      async reflect() {
        return {
          text: '想了一些关系。', selfState: '', diff: {},
          relationships: [
            { target: 'bob', summary: '和 bob 成了朋友', change: 'new', evidence: ['ghost'] },
            { target: 'carol', summary: '和 carol 很熟', change: 'new', evidence: [] },
          ],
        }
      },
    },
  })
  assert.equal(result.reflected, true)
  assert.equal(result.relationshipDecisions.length, 2)
  assert.equal(result.relationshipDecisions[0].action, 'rejected')
  assert.equal(result.relationshipDecisions[0].reason, 'invalid_evidence')
  assert.equal(result.relationshipDecisions[1].action, 'rejected')
  assert.equal(result.relationshipDecisions[1].reason, 'insufficient_evidence')
  assert.equal(store.count('relationships'), 0)
  store.close()

  // No diary and no unfinished item: do not call the model, do not write a reflection.
  const emptyStore = new LifeStore(':memory:')
  emptyStore.addSubject('u1', 'test')
  seedEpisodes(emptyStore, 'u1', [{ id: 'e1', createdAt: t, content: '只是一段经历。' }])
  let called = 0
  const none = await runReflection({
    store: emptyStore, subjectId: 'u1', day, now,
    model: { async reflect() { called += 1; return { text: '编的', selfState: '编的', evidence: ['e1'] } } },
  })
  assert.equal(none.reflected, false)
  assert.equal(none.reason, 'no_material')
  assert.equal(called, 0)
  assert.equal(emptyStore.count('reflections'), 0)
  emptyStore.close()
})

test('reflection: local_only diary sources do not enter the model call', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  const now = at(2026, 3, 9, 23, 30)
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  store.addSource({ id: 'src-secret', sourceKind: 'user', trust: 'trusted', sensitivity: 'local_only' })
  seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '秘密', sourceId: 'src-secret' }])
  store.addDiary({ id: 'd-secret', subjectId: 'u1', day, text: '我记下了一个秘密。', sourceRefs: ['e1'] })
  let called = 0
  const result = await runReflection({
    store, subjectId: 'u1', day, now,
    model: { async reflect() { called += 1; return { text: 'x' } } },
  })
  assert.equal(result.reflected, false)
  assert.equal(result.reason, 'no_material')
  assert.equal(called, 0)
  assert.equal(store.count('reflections'), 0)
  store.close()
})

test('planReflection: daily quiet-time cadence and bounded catch-up', () => {
  const reflections = new Set()
  const hasReflection = (day) => reflections.has(day)

  // 10:00 before quiet time -> reflect the day that just ended.
  const morning = planReflection({
    subjectId: 'u1', now: at(2026, 3, 10, 10, 0), hasReflection,
    daysWithMaterial: ['2026-03-09'],
  })
  assert.equal(morning.due, true)
  assert.equal(morning.day, '2026-03-09')
  assert.equal(morning.reason, 'quiet_reflection')
  assert.equal(morning.backlog, false)

  // 23:30 after quiet time -> reflect today.
  const night = planReflection({
    subjectId: 'u1', now: at(2026, 3, 10, 23, 30), hasReflection,
    daysWithMaterial: ['2026-03-10'],
  })
  assert.equal(night.due, true)
  assert.equal(night.day, '2026-03-10')

  // Today already reflected and nothing missed -> wait for the next quiet time.
  reflections.add('2026-03-09')
  const caughtUp = planReflection({
    subjectId: 'u1', now: at(2026, 3, 10, 10, 0), hasReflection,
    daysWithMaterial: ['2026-03-09'],
  })
  assert.equal(caughtUp.due, false)
  assert.equal(caughtUp.reason, 'before_quiet_time')
  assert.equal(caughtUp.nextAt, at(2026, 3, 10, 23, 0))

  // A missed day with material is caught up exactly once.
  const catchUp = planReflection({
    subjectId: 'u1', now: at(2026, 3, 12, 10, 0), hasReflection,
    daysWithMaterial: ['2026-03-08', '2026-03-09', '2026-03-10'],
    policy: { catchUpDays: 7 },
  })
  assert.equal(catchUp.due, true)
  assert.equal(catchUp.day, '2026-03-10')
  assert.equal(catchUp.backlog, true)
  assert.equal(catchUp.reason, 'catch_up')

  // No diaries but an open prospective item still gives the day material.
  const withProspective = planReflection({
    subjectId: 'u1', now: at(2026, 3, 10, 10, 0), hasReflection: () => false,
    daysWithMaterial: [], hasProspective: true,
  })
  assert.equal(withProspective.due, true)
  assert.equal(withProspective.day, '2026-03-09')

  // No material at all -> nothing due and no fabricated reflection.
  const nothing = planReflection({
    subjectId: 'u1', now: at(2026, 3, 10, 10, 0), hasReflection: () => false, daysWithMaterial: [],
  })
  assert.equal(nothing.due, false)
  assert.equal(nothing.reason, 'before_quiet_time')

  // Catch-up is bounded by catchUpDays.
  const tooOld = planReflection({
    subjectId: 'u1', now: at(2026, 3, 20, 10, 0), hasReflection: () => false,
    daysWithMaterial: ['2026-03-01'], policy: { catchUpDays: 3 },
  })
  assert.equal(tooOld.due, false)
})

test('runDiaryPolicy: writes the idle-window diary then the daily reflection, idempotent after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-diary-policy-'))
  const path = join(dir, 'life.db')
  try {
    let store = new LifeStore(path)
    store.addSubject('u1', 'test')
    const t = at(2026, 3, 10, 20, 0)
    seedEpisodes(store, 'u1', [
      { id: 'e1', sessionId: 's1', createdAt: t, content: '用户：把日记和每日反思分开。' },
      { id: 'e2', sessionId: 's1', createdAt: t + 60_000, content: '用户：每轮不要都写日记。' },
    ])
    let diaryCalls = 0
    let reflectCalls = 0
    const model = {
      async writeDiary({ episodes }) {
        diaryCalls += 1
        assert.equal(episodes.length, 2)
        return '今天和用户聊了记忆的节奏，我记下要把窗口日记和每日反思分开。'
      },
      async reflect(input) {
        reflectCalls += 1
        assert.equal(input.diaries.length, 1)
        return {
          text: '安静时重看今天的日记，确认自己理解了节奏。',
          selfState: '我知道日记按对话窗口写，反思每天一次。', diff: { clarity: 1 },
          evidence: [input.diaries[0].id], relationships: [],
        }
      },
    }
    const now = at(2026, 3, 10, 23, 30) // after quiet time, idle long past
    const first = await runDiaryPolicy({ store, model, subjectId: 'u1', now })
    assert.equal(first.diary.written, true)
    assert.equal(first.diary.kind, 'idle')
    assert.equal(first.reflection.reflected, true)
    assert.equal(first.reflection.day, '2026-03-10')
    assert.equal(first.reflection.stateChanged, true)
    assert.equal(store.count('diary_entries'), 1)
    assert.equal(store.count('reflections'), 1)
    assert.equal(store.count('self_state_versions'), 1)
    assert.equal(diaryCalls, 1)
    assert.equal(reflectCalls, 1)

    // Same wake again: no model call, nothing new.
    const second = await runDiaryPolicy({ store, model, subjectId: 'u1', now: now + 1000 })
    assert.equal(second.diary.written, false)
    assert.equal(second.reflection.reflected, false)
    assert.equal(second.reflection.reason, 'already_reflected')
    assert.equal(diaryCalls, 1)
    assert.equal(reflectCalls, 1)
    assert.equal(store.count('diary_entries'), 1)
    assert.equal(store.count('reflections'), 1)
    assert.equal(store.count('self_state_versions'), 1)
    store.close()

    // Reopen and run again: deterministic ids keep it idempotent across restart.
    store = new LifeStore(path)
    const third = await runDiaryPolicy({ store, model, subjectId: 'u1', now: now + 2000 })
    assert.equal(third.diary.written, false)
    assert.equal(third.reflection.reflected, false)
    assert.equal(diaryCalls, 1)
    assert.equal(reflectCalls, 1)
    assert.equal(store.count('diary_entries'), 1)
    assert.equal(store.count('reflections'), 1)
    assert.equal(store.count('self_state_versions'), 1)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ids are deterministic and the policy defaults match the spec cadence', () => {
  assert.equal(diaryIdFor({ subjectId: 'u1', windowKey: 'session:s9' }), 'diary:u1:session:s9')
  assert.equal(reflectionIdFor({ subjectId: 'u1', day: '2026-03-10' }), 'reflection:u1:2026-03-10')
  assert.equal(DEFAULT_POLICY.minIndependentEvidence, 2)
  assert.equal(DEFAULT_POLICY.catchUpDays > 0, true)
  assert.equal(DEFAULT_POLICY.idleMs > 0, true)
  assert.equal(shiftDay('2026-03-01', -1), '2026-02-28')
})

// --- Real-data snapshot (`~/.dsh/life/life.db`, 2026-12-24) -----------------
// Ids/timestamps/day shape are taken from the live database; text is synthetic
// so no real conversation content is copied into the test suite.
const REAL_SESSION = 'session-56f87f5e-b259-4e09-a0e6-c1b2b3cf9f75'
const REAL_DAY = '2026-12-24'
const REAL_EPISODES = [
  { id: `${REAL_SESSION}:18145`, createdAt: at(2026, 12, 24, 11, 17, 25), content: '用户：先验证来源，再谈反思。' },
  { id: `${REAL_SESSION}:18239`, createdAt: at(2026, 12, 24, 11, 20, 6), content: '用户：安静时的反思只读有来源的日记。' },
  { id: `${REAL_SESSION}:18266`, createdAt: at(2026, 12, 24, 11, 20, 56), content: '用户：不要覆盖旧记录。' },
]
const REAL_LEGACY_REFLECTION_ID = 'reflection:default:2026-12-24'
const REAL_SOURCED_DIARY_ID = 'diary:default:idle:1798082245745'
const REAL_LEGACY_DIARY_ID = 'diary:default:2026-12-24'

function realDataStore() {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'subject')
  store.ensureLifecycle('default') // seed -> active
  for (const ep of REAL_EPISODES) {
    const sourceId = `se:${ep.id}`
    store.addSource({ id: sourceId, sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
    seedEpisodes(store, 'default', [{ id: ep.id, sessionId: REAL_SESSION, createdAt: ep.createdAt, content: ep.content, sourceId }])
  }
  // Legacy daily job ran at 11:16, before the first episode (11:17:25) and
  // before quiet hour: an unsourced diary and a pre-quiet reflection for 12-24.
  store.addDiary({
    id: REAL_LEGACY_DIARY_ID, subjectId: 'default', day: REAL_DAY,
    text: '我记下了一个旧日子的片段。', sourceRefs: [], createdAt: at(2026, 12, 24, 11, 16, 28),
  })
  store.addReflection({
    id: REAL_LEGACY_REFLECTION_ID, subjectId: 'default', day: REAL_DAY,
    text: '旧每日任务留下的反思。', beforeState: '', afterState: '旧状态', createdAt: at(2026, 12, 24, 11, 16, 31),
  })
  store.addSelfState({
    id: 'self:default:1', subjectId: 'default', version: 1, text: '旧状态', diff: {}, createdAt: at(2026, 12, 24, 11, 16, 31),
  })
  // Source-backed idle-window diary written by the new policy at 19:09,
  // covering all three real-session episodes (so no diary work is due).
  store.addDiary({
    id: REAL_SOURCED_DIARY_ID, subjectId: 'default', day: REAL_DAY,
    text: '我记下今天从会话里整理的三段经历，先记来源再下结论。',
    sourceRefs: REAL_EPISODES.map((ep) => ep.id), createdAt: at(2026, 12, 24, 19, 9, 4),
  })
  return store
}

test('real-data quiet hour: legacy pre-quiet reflection is preserved, quiet-hour reflection runs once on sourced material', async () => {
  const store = realDataStore()
  let writeDiaryCalls = 0
  let reflectCalls = 0
  const inputs = []
  const model = {
    async writeDiary() { writeDiaryCalls += 1; return '我不该在这个窗口写日记。' },
    async reflect(input) {
      reflectCalls += 1
      inputs.push(input)
      return {
        text: '安静时回看今天的日记，我把能追溯到来源的部分记下来。',
        selfState: '我知道今天的对话有来源可查，只依据有来源的日记更新自己。',
        diff: { provenance: 'checked' },
        evidence: [REAL_SOURCED_DIARY_ID],
        relationships: [
          { target: 'user', summary: '和用户一起验收记忆系统', change: 'new', evidence: [`${REAL_SESSION}:18145`] },
          { target: 'legacy', summary: '从无来源旧日记推出来的关系', change: 'new', evidence: [REAL_LEGACY_DIARY_ID] },
        ],
      }
    },
  }

  // 19:09, still before quiet hour (23:00): no reflection yet.
  const early = await runDiaryPolicy({ store, model, subjectId: 'default', now: at(2026, 12, 24, 19, 9, 5) })
  assert.equal(early.diary.written, false)
  assert.equal(early.diary.reason, 'no_episodes')
  assert.equal(early.reflection.reflected, false)
  assert.equal(early.reflection.reason, 'before_quiet_time')
  assert.equal(reflectCalls, 0)

  // 23:05 quiet hour: the pre-quiet legacy row must not swallow the day's
  // quiet-hour reflection, and the unsourced legacy diary must not be used.
  const quietNow = at(2026, 12, 24, 23, 5)
  const quiet = await runDiaryPolicy({ store, model, subjectId: 'default', now: quietNow })
  assert.equal(quiet.reflection.reflected, true)
  assert.equal(quiet.reflection.day, REAL_DAY)
  assert.equal(quiet.reflection.id, 'reflection:default:2026-12-24:quiet')
  assert.equal(quiet.reflection.stateChanged, true)
  assert.equal(quiet.reflection.selfStateVersion, 2)
  assert.deepEqual(quiet.reflection.preQuietReflections, [REAL_LEGACY_REFLECTION_ID])
  assert.equal(reflectCalls, 1)
  assert.equal(writeDiaryCalls, 0)
  assert.deepEqual(inputs[0].diaries.map((d) => d.id), [REAL_SOURCED_DIARY_ID])
  assert.equal(inputs[0].episodes.length, REAL_EPISODES.length)
  assert.equal(inputs[0].catalog.some((c) => c.id === REAL_LEGACY_DIARY_ID), false)

  // One episode is not enough for a relationship conclusion; the unsourced
  // legacy diary is not a valid evidence ref at all.
  assert.deepEqual(
    quiet.reflection.relationshipDecisions.map((d) => [d.target, d.action, d.reason]),
    [['user', 'rejected', 'insufficient_evidence'], ['legacy', 'rejected', 'invalid_evidence']],
  )
  assert.equal(store.count('relationships'), 0)

  // Legacy reflection is untouched; the quiet-hour one is a separate row.
  const rows = store.listReflections('default')
  assert.equal(rows.length, 2)
  const legacy = rows.find((r) => r.id === REAL_LEGACY_REFLECTION_ID)
  assert.equal(legacy.text, '旧每日任务留下的反思。')
  assert.equal(legacy.created_at, at(2026, 12, 24, 11, 16, 31))
  assert.equal(rows.find((r) => r.id === 'reflection:default:2026-12-24:quiet').day, REAL_DAY)
  assert.equal(store.latestSelfState('default').version, 2)
  assert.equal(
    store.listAudit('default').some((row) => row.event === 'reflection'
      && JSON.parse(row.payload_json ?? '{}').reflectionId === 'reflection:default:2026-12-24:quiet'),
    true,
  )

  // Same quiet hour again / restart: no second model call, no second row.
  const again = await runDiaryPolicy({ store, model, subjectId: 'default', now: quietNow + 60_000 })
  assert.equal(again.reflection.reflected, false)
  assert.equal(again.reflection.reason, 'already_reflected')
  assert.equal(reflectCalls, 1)
  assert.equal(store.count('reflections'), 2)
  assert.equal(store.count('self_state_versions'), 2)

  // 12-25 23:05 with no material: no fabricated reflection, honest reason.
  const nextDay = await runDiaryPolicy({ store, model, subjectId: 'default', now: at(2026, 12, 25, 23, 5) })
  assert.equal(nextDay.reflection.reflected, false)
  assert.equal(nextDay.reflection.reason, 'no_material')
  assert.equal(reflectCalls, 1)
  store.close()
})

test('real-data catch-up: a missed quiet hour is caught up once and bounded by catchUpDays', async () => {
  const store = realDataStore()
  const day25 = '2026-12-25'
  const ep25 = {
    id: `${REAL_SESSION}:26100`, createdAt: at(2026, 12, 25, 15, 0),
    content: '用户：明天再继续验收。',
  }
  store.addSource({ id: `se:${ep25.id}`, sourceKind: 'user_direct', trust: 'trusted_user', sensitivity: 'normal' })
  seedEpisodes(store, 'default', [{ ...ep25, sessionId: REAL_SESSION, sourceId: `se:${ep25.id}` }])
  store.addDiary({
    id: 'diary:default:idle:1798134000000', subjectId: 'default', day: day25,
    text: '我记下用户说明天继续验收。', sourceRefs: [ep25.id], createdAt: at(2026, 12, 25, 15, 30),
  })
  let reflectCalls = 0
  const inputs = []
  const model = {
    async writeDiary() { return '我不该在这个窗口写日记。' },
    async reflect(input) {
      reflectCalls += 1
      inputs.push(input)
      return { text: '补上 12-25 错过的安静时反思。', selfState: '', diff: {}, evidence: [], relationships: [] }
    },
  }

  // 2027-01-01 23:05: 12-25 is 7 days back, outside the 7-day catch-up window.
  const tooOld = await runDiaryPolicy({ store, model, subjectId: 'default', now: at(2027, 1, 1, 23, 5) })
  assert.equal(tooOld.reflection.reflected, false)
  assert.equal(tooOld.reflection.reason, 'no_material')
  assert.equal(reflectCalls, 0)

  // 2026-12-31 23:05: 12-25 is 6 days back (inside catchUpDays) -> caught up.
  const catchUpNow = at(2026, 12, 31, 23, 5)
  const caught = await runDiaryPolicy({ store, model, subjectId: 'default', now: catchUpNow })
  assert.equal(caught.reflectionPlan.due, true)
  assert.equal(caught.reflectionPlan.reason, 'catch_up')
  assert.equal(caught.reflectionPlan.backlog, true)
  assert.equal(caught.reflection.reflected, true)
  assert.equal(caught.reflection.day, day25)
  assert.equal(caught.reflection.id, 'reflection:default:2026-12-25')
  assert.equal(reflectCalls, 1)
  // Only sourced diaries enter the catch-up reflection (legacy unsourced one is skipped).
  assert.deepEqual(inputs[0].diaries.map((d) => d.id).sort(), [REAL_SOURCED_DIARY_ID, 'diary:default:idle:1798134000000'].sort())

  // Caught up exactly once.
  const again = await runDiaryPolicy({ store, model, subjectId: 'default', now: catchUpNow + 60_000 })
  assert.equal(again.reflection.reflected, false)
  assert.equal(again.reflection.reason, 'no_material')
  assert.equal(reflectCalls, 1)
  assert.equal(store.count('reflections'), 2)
  store.close()
})

test('runDiaryPolicy: paused/archived lifecycle freezes diary and reflection (FR-10)', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  store.ensureLifecycle('u1') // seed -> active
  const t = at(2026, 3, 10, 20, 0)
  seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户：今天先到这里。' }])
  store.transitionLifecycle('u1', 'paused', { by: 'owner', reason: 'test' })
  let calls = 0
  const model = {
    async writeDiary() { calls += 1; return '我写了。' },
    async reflect() { calls += 1; return { text: '我反思了。' } },
  }

  const paused = await runDiaryPolicy({ store, model, subjectId: 'u1', now: at(2026, 3, 10, 23, 30) })
  assert.equal(paused.diary.written, false)
  assert.equal(paused.reflection.reflected, false)
  assert.equal(paused.reflection.reason, 'lifecycle_paused')
  assert.equal(paused.diaryPlan.due, false)
  assert.equal(calls, 0)
  assert.equal(store.count('diary_entries'), 0)
  assert.equal(store.count('reflections'), 0)

  store.transitionLifecycle('u1', 'archived', { by: 'owner', reason: 'test' })
  const archived = await runDiaryPolicy({ store, model, subjectId: 'u1', now: at(2026, 3, 10, 23, 30) })
  assert.equal(archived.reflection.reason, 'lifecycle_archived')
  assert.equal(calls, 0)
  assert.equal(store.count('diary_entries'), 0)
  assert.equal(store.count('reflections'), 0)
  store.close()
})

// --- Truncated-window coverage (`real library shape`, 2026-12-24) ----------
// The live database held one idle window of 45 episodes; the old
// `maxEpisodesPerDiary=40` code stored only the last 40 under
// `diary:default:idle:1798082245745`, leaving the first 5 uncovered. Because
// the window id was already taken, `planDiaryWindow` answered
// `already_written` for that window forever. Text is synthetic; ids, session
// shape and timestamps follow the live rows.
const LEGACY_IDLE_START = 1798082245745
const LEGACY_SESSION = 'session-56f87f5e-b259-4e09-a0e6-c1b2b3cf9f75'

test('legacy last-40 idle diary is preserved; the early 5 episodes become a traceable follow-up segment', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('default', 'subject')
  const rows = buildIdleRows({ count: 45, start: LEGACY_IDLE_START, sessionId: LEGACY_SESSION })
  seedEpisodes(store, 'default', rows)

  const originalId = `diary:default:idle:${LEGACY_IDLE_START}`
  const originalText = '我记下窗口后段的四十段对话，先记来源再下结论。'
  const originalRefs = rows.slice(5).map((r) => r.id) // what the old capWindow kept
  store.addDiary({
    id: originalId, subjectId: 'default', day: '2026-12-24', text: originalText,
    sourceRefs: originalRefs, createdAt: LEGACY_IDLE_START + 45 * 30_000 + 60_000,
  })

  const now = LEGACY_IDLE_START + 44 * 30_000 + DEFAULT_POLICY.idleMs + 1000
  const plan = planDiaryWindow({
    subjectId: 'default', now, episodes: store.listEpisodes('default'),
    existingDiaries: store.listDiaries('default'),
  })
  assert.equal(plan.due, true, JSON.stringify(plan))
  assert.equal(plan.id, `${originalId}:seg:0`)
  assert.equal(plan.baseWindowKey, `idle:${LEGACY_IDLE_START}`)
  assert.equal(plan.segmentIndex, 0)
  assert.equal(plan.segmentCount, 2)
  assert.equal(plan.windowEpisodeCount, 45)
  assert.equal(plan.truncated, true)
  assert.deepEqual(plan.episodeIds, rows.slice(0, 5).map((r) => r.id))
  assert.equal(plan.episodeCount, 5)
  assert.equal(plan.pendingEpisodes, 0)
  assert.equal(plan.day, '2026-12-24')

  // Planning twice before writing returns the same segment (idempotent).
  const again = planDiaryWindow({
    subjectId: 'default', now, episodes: store.listEpisodes('default'),
    existingDiaries: store.listDiaries('default'),
  })
  assert.equal(again.id, plan.id)
  assert.deepEqual(again.episodeIds, plan.episodeIds)

  let calls = 0
  const model = {
    async writeDiary({ episodes }) {
      calls += 1
      return `我补记了窗口开头被旧截断漏掉的 ${episodes.length} 段对话，仍然只依据来源记下。`
    },
  }
  const written = await writeDiaryForWindow({ store, model, subjectId: 'default', plan, now })
  assert.equal(written.written, true)
  assert.equal(written.id, plan.id)
  assert.equal(calls, 1)
  assert.equal(store.count('diary_entries'), 2)

  // The original diary is untouched: same text, same sources, same row.
  const original = store.listDiaries('default').find((d) => d.id === originalId)
  assert.equal(original.text, originalText)
  assert.deepEqual(JSON.parse(original.source_refs_json), originalRefs)
  const followUp = store.listDiaries('default').find((d) => d.id === plan.id)
  assert.deepEqual(JSON.parse(followUp.source_refs_json), rows.slice(0, 5).map((r) => r.id))

  // All 45 episodes are covered; the window is not planned again.
  const covered = countCovered(store, 'default')
  for (const row of rows) assert.equal(covered.has(row.id), true, row.id)
  const done = planDiaryWindow({
    subjectId: 'default', now: now + 60_000, episodes: store.listEpisodes('default'),
    existingDiaries: store.listDiaries('default'),
  })
  assert.equal(done.due, false)
  assert.equal(done.reason, 'no_episodes')

  // Re-writing the same plan or re-planning never creates a duplicate row.
  const replay = await writeDiaryForWindow({ store, model, subjectId: 'default', plan, now: now + 120_000 })
  assert.equal(replay.written, false)
  assert.equal(replay.reason, 'already_written')
  assert.equal(store.count('diary_entries'), 2)
  store.close()
})

test('a fresh 45-episode idle window is split into base + seg:1, each coverable once and bounded by the cap', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  const start = at(2026, 12, 24, 14, 0)
  const rows = buildIdleRows({ count: 45, start, sessionId: 's-fresh' })
  seedEpisodes(store, 'u1', rows)
  const now = start + 44 * 30_000 + DEFAULT_POLICY.idleMs + 1000
  const planInput = {
    subjectId: 'u1', now, episodes: store.listEpisodes('u1'), existingDiaries: store.listDiaries('u1'),
  }

  const plan1 = planDiaryWindow(planInput)
  assert.equal(plan1.due, true, JSON.stringify(plan1))
  assert.equal(plan1.id, `diary:u1:idle:${start}`)
  assert.equal(plan1.segmentIndex, 0)
  assert.equal(plan1.segmentCount, 2)
  assert.deepEqual(plan1.episodeIds, rows.slice(0, 40).map((r) => r.id))
  assert.equal(plan1.pendingEpisodes, 5)
  assert.equal(plan1.truncated, true)

  const model = {
    async writeDiary({ episodes }) {
      return `我记下窗口里的 ${episodes.length} 段对话，先记来源再下结论。`
    },
  }
  const first = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan: plan1, now })
  assert.equal(first.written, true)
  assert.equal(store.count('diary_entries'), 1)

  const plan2 = planDiaryWindow({
    subjectId: 'u1', now, episodes: store.listEpisodes('u1'), existingDiaries: store.listDiaries('u1'),
  })
  assert.equal(plan2.due, true, JSON.stringify(plan2))
  assert.equal(plan2.id, `diary:u1:idle:${start}:seg:1`)
  assert.equal(plan2.segmentIndex, 1)
  assert.equal(plan2.baseWindowKey, `idle:${start}`)
  assert.deepEqual(plan2.episodeIds, rows.slice(40).map((r) => r.id))
  assert.equal(plan2.pendingEpisodes, 0)

  // Still idempotent: re-planning before the write yields the same segment.
  const plan2Again = planDiaryWindow({
    subjectId: 'u1', now: now + 30_000, episodes: store.listEpisodes('u1'), existingDiaries: store.listDiaries('u1'),
  })
  assert.equal(plan2Again.id, plan2.id)
  assert.deepEqual(plan2Again.episodeIds, plan2.episodeIds)

  const second = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan: plan2, now })
  assert.equal(second.written, true)
  assert.equal(store.count('diary_entries'), 2)
  for (const diary of store.listDiaries('u1')) {
    assert.ok(JSON.parse(diary.source_refs_json).length <= DEFAULT_POLICY.maxEpisodesPerDiary)
  }
  const covered = countCovered(store, 'u1')
  for (const row of rows) assert.equal(covered.has(row.id), true, row.id)

  const done = planDiaryWindow({
    subjectId: 'u1', now: now + 60_000, episodes: store.listEpisodes('u1'), existingDiaries: store.listDiaries('u1'),
  })
  assert.equal(done.due, false)
  assert.equal(done.reason, 'no_episodes')
  store.close()
})

test('legacy-truncated 85-episode window converges through deterministic follow-up segments (no loop)', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  const start = at(2026, 12, 24, 15, 0)
  const rows = buildIdleRows({ count: 85, start, sessionId: 's-large', stepMs: 20_000 })
  seedEpisodes(store, 'u1', rows)
  const originalId = `diary:u1:idle:${start}`
  store.addDiary({
    id: originalId, subjectId: 'u1', day: '2026-12-24',
    text: '我记下窗口后段的四十段对话，先记来源再下结论。',
    sourceRefs: rows.slice(45).map((r) => r.id), // old code kept the last 40
    createdAt: start + 85 * 20_000 + 60_000,
  })
  const now = start + 84 * 20_000 + DEFAULT_POLICY.idleMs + 1000
  const model = {
    async writeDiary({ episodes }) {
      return `我记下窗口里的 ${episodes.length} 段对话，先记来源再下结论。`
    },
  }

  const seen = []
  let stopped = null
  for (let i = 0; i < 10; i += 1) {
    const plan = planDiaryWindow({
      subjectId: 'u1', now, episodes: store.listEpisodes('u1'), existingDiaries: store.listDiaries('u1'),
    })
    if (!plan.due) { stopped = plan; break }
    assert.equal(seen.includes(plan.id), false, `segment ${plan.id} planned twice`)
    seen.push(plan.id)
    assert.ok(plan.episodeCount >= 1 && plan.episodeCount <= DEFAULT_POLICY.maxEpisodesPerDiary)
    const written = await writeDiaryForWindow({ store, model, subjectId: 'u1', plan, now })
    assert.equal(written.written, true, JSON.stringify(written))
  }
  assert.deepEqual(seen, [`${originalId}:seg:0`, `${originalId}:seg:1`])
  assert.equal(stopped?.reason, 'no_episodes')
  assert.equal(store.count('diary_entries'), 3)
  const covered = countCovered(store, 'u1')
  for (const row of rows) assert.equal(covered.has(row.id), true, row.id)
  const original = store.listDiaries('u1').find((d) => d.id === originalId)
  assert.equal(original.text, '我记下窗口后段的四十段对话，先记来源再下结论。')
  store.close()
})

test('session-ended window over the cap continues with seg:1 and then reports already_written', async () => {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  const start = at(2026, 12, 24, 16, 0)
  const sessionId = 'sess-45'
  const rows = buildIdleRows({ count: 45, start, sessionId })
  seedEpisodes(store, 'u1', rows)
  const now = start + 44 * 30_000 + 60_000
  const model = {
    async writeDiary({ episodes }) {
      return `我记下这个会话里的 ${episodes.length} 段对话，先记来源再下结论。`
    },
  }

  const plan1 = planDiaryWindow({
    subjectId: 'u1', now, episodes: store.listEpisodes('u1'),
    existingDiaries: store.listDiaries('u1'), sessionEnded: true, sessionId,
  })
  assert.equal(plan1.due, true)
  assert.equal(plan1.id, `diary:u1:session:${sessionId}`)
  assert.deepEqual(plan1.episodeIds, rows.slice(0, 40).map((r) => r.id))
  assert.equal((await writeDiaryForWindow({ store, model, subjectId: 'u1', plan: plan1, now })).written, true)

  const plan2 = planDiaryWindow({
    subjectId: 'u1', now, episodes: store.listEpisodes('u1'),
    existingDiaries: store.listDiaries('u1'), sessionEnded: true, sessionId,
  })
  assert.equal(plan2.due, true, JSON.stringify(plan2))
  assert.equal(plan2.id, `diary:u1:session:${sessionId}:seg:1`)
  assert.deepEqual(plan2.episodeIds, rows.slice(40).map((r) => r.id))
  assert.equal((await writeDiaryForWindow({ store, model, subjectId: 'u1', plan: plan2, now })).written, true)

  const done = planDiaryWindow({
    subjectId: 'u1', now, episodes: store.listEpisodes('u1'),
    existingDiaries: store.listDiaries('u1'), sessionEnded: true, sessionId,
  })
  assert.equal(done.due, false)
  assert.equal(done.reason, 'already_written')
  assert.equal(store.count('diary_entries'), 2)
  store.close()
})
