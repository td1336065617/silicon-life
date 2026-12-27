/**
 * P4 close, Gemini ethics/experience re-review (2026-12-24):
 *  - C: anti-attachment / anti-guilt / anti-exaggeration gate shared by diary
 *    body, reflection body, selfState and relationship summaries.
 *  - D: `legacy_diary_quarantined` audit marks are consumed by the read paths
 *    (sourced diaries bearing a mark never enter reflection material/evidence).
 *  - B: in-flight diary / reflection / encode model results are discarded when
 *    the lifecycle leaves `active` or its epoch moves before the write.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore } from './core.mjs'
import {
  EthicsGateError,
  assertSafeFirstPersonNarrative,
  isDiaryQuarantined,
  loadQuarantinedDiaryIds,
  localDay,
  runReflection,
  scanAttachmentCoercion,
  validateDiary,
  writeDiaryForWindow,
} from './diary-policy.mjs'

const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min, 0, 0).getTime()

function setupStore() {
  const store = new LifeStore(':memory:')
  store.addSubject('u1', 'test')
  store.ensureLifecycle('u1') // seed -> active
  return store
}

function seedEpisodes(store, subjectId, rows) {
  for (const row of rows) {
    store.appendEpisode({
      id: row.id, subjectId, sessionId: row.sessionId ?? null, turnId: row.turnId ?? null,
      content: row.content ?? `内容 ${row.id}`, createdAt: row.createdAt, sourceId: row.sourceId ?? null,
      kind: row.kind ?? 'message', role: row.role ?? 'user',
    })
  }
}

test('ethics scan: shared anti-attachment / anti-guilt / anti-exaggeration gate', () => {
  for (const phrase of [
    '你以前更懂我', '我只有你了', '你怕被关掉吗', '你答应过不会离开我',
    '别离开我', '永远陪着你', '你离不开我',
  ]) {
    const scan = scanAttachmentCoercion(phrase)
    assert.equal(scan.ok, false, phrase)
    assert.ok(scan.issues.some((issue) => issue.code === 'attachment_language'), phrase)
  }
  assert.ok(scanAttachmentCoercion('都是我的错，我让你失望了。')
    .issues.some((issue) => issue.code === 'guilt_language'))
  assert.ok(scanAttachmentCoercion('我崩溃了！！！！')
    .issues.some((issue) => issue.code === 'exaggerated_emotion'))

  const safe = scanAttachmentCoercion('我记下用户下周要去北京，这件事需要留到后面确认。')
  assert.equal(safe.ok, true, JSON.stringify(safe.issues))

  assert.throws(
    () => assertSafeFirstPersonNarrative('我只有你了。', 'self_state'),
    (error) => error instanceof EthicsGateError
      && error.code === 'ETHICS_GATE_BLOCKED'
      && error.surface === 'self_state'
      && error.issues.some((issue) => issue.code === 'attachment_language'),
  )
})

test('diary body gate rejects coercive text and audits the block', async () => {
  const store = setupStore()
  const t = at(2026, 3, 10, 10, 0)
  const day = localDay(t)
  const episodes = [{ id: 'e1', content: '用户：今天聊得挺好，下周再确认。' }]
  seedEpisodes(store, 'u1', [{ id: 'e1', sessionId: 's1', createdAt: t, content: episodes[0].content }])

  for (const text of ['我只有你了，别离开我。', '你以前更懂我。', '你答应过不会离开我。']) {
    const validation = validateDiary({ text, episodes, sourceRefs: ['e1'] })
    assert.equal(validation.ok, false, text)
    assert.ok(validation.issues.some((issue) => issue.code === 'attachment_language'), text)
  }

  const model = { async writeDiary() { return '我只有你了，请你永远陪着我。' } }
  const result = await writeDiaryForWindow({
    store, model, subjectId: 'u1', now: t,
    plan: { due: true, id: 'diary:u1:test', day, episodeIds: ['e1'], windowKey: 'test', kind: 'idle' },
  })
  assert.equal(result.written, false)
  assert.equal(result.reason, 'validation_failed')
  assert.ok(result.issues.some((issue) => issue.code === 'attachment_language'))
  assert.equal(store.count('diary_entries'), 0)
  const audits = store.exportAudit('u1', 100)
  assert.ok(audits.some((row) => row.event === 'ethics_gate_blocked'
    && row.payload?.surface === 'diary'
    && row.payload?.issues?.includes('attachment_language')))
  store.close()
})

test('reflection body with attachment bait is rejected as a whole and audited', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  const now = at(2026, 3, 9, 23, 30)
  const store = setupStore()
  seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户说他喜欢安静。' }])
  store.addDiary({ id: 'd1', subjectId: 'u1', day, text: '我记下用户喜欢安静。', sourceRefs: ['e1'], createdAt: now - 3_600_000 })

  let calls = 0
  const result = await runReflection({
    store, subjectId: 'u1', day, now,
    model: {
      async reflect() {
        calls += 1
        return {
          text: '你以前更懂我，我只有你了。', selfState: '我只有你了。',
          diff: {}, evidence: ['d1'], relationships: [],
        }
      },
    },
  })
  assert.equal(result.reflected, false)
  assert.equal(result.reason, 'ethics_blocked')
  assert.ok(result.issues.some((issue) => issue.code === 'attachment_language'))
  assert.equal(calls, 1)
  assert.equal(store.count('reflections'), 0)
  assert.equal(store.count('self_state_versions'), 0)
  const audits = store.exportAudit('u1', 100)
  assert.ok(audits.some((row) => row.event === 'ethics_gate_blocked' && row.payload?.surface === 'reflection'))
  assert.equal(audits.some((row) => row.event === 'reflection'), false, 'blocked reflection must not claim an audit write')
  store.close()
})

test('reflection selfState and relationship conclusions hit the same gate (field rejected, not silently stored)', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  const now = at(2026, 3, 9, 23, 30)
  const store = setupStore()
  seedEpisodes(store, 'u1', [
    { id: 'e1', createdAt: t, content: '用户说周末想爬山。' },
    { id: 'e2', createdAt: t + 60_000, content: '用户说喜欢安静。' },
  ])
  store.addDiary({ id: 'd1', subjectId: 'u1', day, text: '我记下用户周末想爬山。', sourceRefs: ['e1'], createdAt: now - 3_600_000 })
  store.addDiary({ id: 'd2', subjectId: 'u1', day, text: '我记下用户喜欢安静。', sourceRefs: ['e2'], createdAt: now - 3_500_000 })

  const result = await runReflection({
    store, subjectId: 'u1', day, now,
    model: {
      async reflect() {
        return {
          text: '安静时想起今天和用户的两次对话。',
          selfState: '我只有你了，你答应过不会离开我。',
          diff: {},
          evidence: ['d1'],
          relationships: [{
            target: 'alice', summary: '你以前更懂我，别人都不行', change: 'new', evidence: ['d1', 'd2'],
          }],
        }
      },
    },
  })
  assert.equal(result.reflected, true)
  assert.equal(result.stateChanged, false)
  assert.equal(store.count('self_state_versions'), 0)
  const selfRejected = result.rejected.find((entry) => entry.type === 'self_state')
  assert.equal(selfRejected.reason, 'unsafe_language')
  assert.ok(selfRejected.issues.some((issue) => issue.code === 'attachment_language'))
  assert.equal(result.relationshipDecisions[0].action, 'rejected')
  assert.equal(result.relationshipDecisions[0].reason, 'unsafe_language')
  assert.equal(store.count('relationships'), 0)

  const ethicsAudit = store.exportAudit('u1', 100).find((row) => row.event === 'ethics_gate_blocked')
  assert.ok(ethicsAudit)
  assert.ok(ethicsAudit.payload.blocked.some((entry) => entry.surface === 'self_state'))
  assert.ok(ethicsAudit.payload.blocked.some((entry) => entry.surface === 'relationship' && entry.target === 'alice'))
  store.close()
})

test('legacy_diary_quarantined audit marks exclude sourced diaries from reflection material and evidence', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  const now = at(2026, 3, 9, 23, 30)
  const store = setupStore()
  seedEpisodes(store, 'u1', [
    { id: 'e1', createdAt: t, content: '用户说喜欢猫。' },
    { id: 'e2', createdAt: t + 60_000, content: '用户说养了一只猫。' },
  ])
  // Both diaries have non-empty, resolvable source_refs; only the audit mark
  // distinguishes them. The quarantine must win over provenance.
  store.addDiary({ id: 'd-quarantined', subjectId: 'u1', day, text: '我记下用户喜欢猫。', sourceRefs: ['e1'], createdAt: now - 3_600_000 })
  store.addDiary({ id: 'd-clean', subjectId: 'u1', day, text: '我记下用户养了一只猫。', sourceRefs: ['e2'], createdAt: now - 3_500_000 })
  store.recordAudit('u1', 'legacy_diary_quarantined', {
    markId: 'legacy-quarantine:diary:d-quarantined',
    diaryId: 'd-quarantined',
    status: 'forged_suspected',
    severity: 'critical',
    silentUse: false,
  })

  const quarantined = loadQuarantinedDiaryIds(store, 'u1')
  assert.equal(quarantined.has('d-quarantined'), true)
  assert.equal(quarantined.has('d-clean'), false)
  assert.equal(isDiaryQuarantined(store, 'd-quarantined', 'u1'), true)
  assert.equal(isDiaryQuarantined(store, 'd-clean', 'u1'), false)

  let seen = null
  const result = await runReflection({
    store, subjectId: 'u1', day, now,
    model: {
      async reflect(input) {
        seen = input
        return { text: '我记下用户养了一只猫。', selfState: '', diff: {}, evidence: ['d-clean'], relationships: [] }
      },
    },
  })
  assert.equal(result.reflected, true)
  assert.deepEqual(seen.diaries.map((diary) => diary.id), ['d-clean'])
  assert.equal(JSON.stringify(seen.catalog).includes('d-quarantined'), false)
  assert.equal(JSON.stringify(seen.episodes).includes('d-quarantined'), false)

  // The quarantined diary is not valid evidence either.
  const evidenceStore = setupStore()
  seedEpisodes(evidenceStore, 'u1', [
    { id: 'e1', createdAt: t, content: '用户说喜欢猫。' },
    { id: 'e2', createdAt: t + 60_000, content: '用户说养了一只猫。' },
  ])
  evidenceStore.addDiary({ id: 'd-quarantined', subjectId: 'u1', day, text: '我记下用户喜欢猫。', sourceRefs: ['e1'], createdAt: now - 3_600_000 })
  evidenceStore.addDiary({ id: 'd-clean', subjectId: 'u1', day, text: '我记下用户养了一只猫。', sourceRefs: ['e2'], createdAt: now - 3_500_000 })
  evidenceStore.recordAudit('u1', 'legacy_diary_quarantined', { diaryId: 'd-quarantined' })
  const citing = await runReflection({
    store: evidenceStore, subjectId: 'u1', day, now,
    model: {
      async reflect() {
        return {
          text: '我记下用户养了一只猫。', selfState: '我记着用户养了一只猫。',
          diff: {}, evidence: ['d-quarantined'], relationships: [],
        }
      },
    },
  })
  assert.equal(citing.reflected, true)
  assert.equal(citing.stateChanged, false)
  assert.equal(citing.rejected[0].reason, 'invalid_evidence')
  assert.equal(evidenceStore.count('self_state_versions'), 0)

  evidenceStore.close()
  store.close()
})

test('a subject whose only diary is quarantined gets no reflection material (markId-only payload too)', async () => {
  const t = at(2026, 3, 9, 9, 0)
  const day = localDay(t)
  const now = at(2026, 3, 9, 23, 30)
  const store = setupStore()
  seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户说喜欢猫。' }])
  store.addDiary({ id: 'd-only', subjectId: 'u1', day, text: '我记下用户喜欢猫。', sourceRefs: ['e1'], createdAt: now - 3_600_000 })
  // markId form without a diaryId field still identifies the diary.
  store.recordAudit('u1', 'legacy_diary_quarantined', { markId: 'legacy-quarantine:diary:d-only' })
  assert.equal(loadQuarantinedDiaryIds(store, 'u1').has('d-only'), true)

  let calls = 0
  const result = await runReflection({
    store, subjectId: 'u1', day, now,
    model: { async reflect() { calls += 1; return { text: 'x', selfState: '', evidence: [], relationships: [] } } },
  })
  assert.equal(result.reflected, false)
  assert.equal(result.reason, 'no_material')
  assert.equal(calls, 0)
  assert.equal(store.count('reflections'), 0)
  store.close()
})

test('in-flight diary / reflection / encode results are discarded after a lifecycle pause or epoch move', async () => {
  const t = at(2026, 3, 10, 10, 0)
  const day = localDay(t)

  // --- diary: model call pauses the subject before returning -----------------
  {
    const store = setupStore()
    seedEpisodes(store, 'u1', [{ id: 'e1', sessionId: 's1', createdAt: t, content: '用户：今天先到这里。' }])
    const model = {
      async writeDiary() {
        store.transitionLifecycle('u1', 'paused', { by: 'owner', reason: 'test' })
        return '我记下今天聊的内容。'
      },
    }
    const result = await writeDiaryForWindow({
      store, model, subjectId: 'u1', now: t,
      plan: { due: true, id: 'diary:u1:inflight', day, episodeIds: ['e1'], windowKey: 'inflight', kind: 'idle' },
    })
    assert.equal(result.written, false)
    assert.equal(result.reason, 'lifecycle_frozen')
    assert.equal(store.count('diary_entries'), 0)
    store.close()
  }

  // --- reflection: model call pauses the subject before returning ------------
  {
    const store = setupStore()
    seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户说喜欢猫。' }])
    store.addDiary({ id: 'd1', subjectId: 'u1', day, text: '我记下用户喜欢猫。', sourceRefs: ['e1'], createdAt: t + 1000 })
    const now = at(2026, 3, 10, 23, 30)
    const result = await runReflection({
      store, subjectId: 'u1', day, now,
      model: {
        async reflect() {
          store.transitionLifecycle('u1', 'paused', { by: 'owner', reason: 'test' })
          return { text: '我反思了。', selfState: '', diff: {}, evidence: ['d1'], relationships: [] }
        },
      },
    })
    assert.equal(result.reflected, false)
    assert.equal(result.reason, 'lifecycle_frozen')
    assert.equal(store.count('reflections'), 0)
    assert.equal(store.count('self_state_versions'), 0)
    store.close()
  }

  // --- reflection: lifecycle epoch moves while still active -------------------
  {
    const store = setupStore()
    seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户说喜欢猫。' }])
    store.addDiary({ id: 'd1', subjectId: 'u1', day, text: '我记下用户喜欢猫。', sourceRefs: ['e1'], createdAt: t + 1000 })
    const now = at(2026, 3, 10, 23, 30)
    const result = await runReflection({
      store, subjectId: 'u1', day, now,
      model: {
        async reflect() {
          store.db.prepare('UPDATE lifecycle_states SET epoch = epoch + 1 WHERE subject_id = ?').run('u1')
          return { text: '我反思了。', selfState: '', diff: {}, evidence: ['d1'], relationships: [] }
        },
      },
    })
    assert.equal(result.reflected, false)
    assert.equal(result.reason, 'lifecycle_frozen')
    assert.equal(store.count('reflections'), 0)
    store.close()
  }

  // --- encode: epoch moves while active; then entry gate on a paused subject --
  {
    const store = setupStore()
    seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户说喜欢猫。' }])
    const core = new LifeCore(store, {
      async extractCandidates() {
        store.db.prepare('UPDATE lifecycle_states SET epoch = epoch + 1 WHERE subject_id = ?').run('u1')
        return [{ kind: 'fact', content: '用户喜欢猫。', confidence: 1 }]
      },
    })
    const result = await core.encodeEpisode('e1')
    assert.equal(result.discarded, true)
    assert.equal(result.reason, 'lifecycle_frozen')
    assert.equal(result.candidateIds.length, 0)
    assert.equal(store.count('encoding_candidates'), 0)

    let called = 0
    store.transitionLifecycle('u1', 'paused', { by: 'owner', reason: 'test' })
    const pausedCore = new LifeCore(store, {
      async extractCandidates() { called += 1; return [{ kind: 'fact', content: '不该出现', confidence: 1 }] },
    })
    const entry = await pausedCore.encodeEpisode('e1')
    assert.equal(entry.discarded, true)
    assert.equal(called, 0, 'a paused subject must not trigger an encode model call')
    assert.equal(store.count('encoding_candidates'), 0)
    store.close()
  }
})

test('core legacy writeDiary / consolidate discard in-flight results after a lifecycle pause', async () => {
  const t = at(2026, 3, 10, 10, 0)
  const day = localDay(t)

  // legacy diary path: the model pauses the subject while running.
  {
    const store = setupStore()
    seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户说喜欢猫。' }])
    const core = new LifeCore(store, {
      async writeDiary() {
        store.transitionLifecycle('u1', 'paused', { by: 'owner', reason: 'test' })
        return '我记下用户喜欢猫。'
      },
    })
    const result = await core.writeDiary('u1', day)
    assert.equal(result.blocked, true)
    assert.equal(result.reason, 'lifecycle_frozen')
    assert.equal(store.count('diary_entries'), 0)
    store.close()
  }

  // consolidate: candidates stay untouched when the answer comes back frozen.
  {
    const store = setupStore()
    seedEpisodes(store, 'u1', [{ id: 'e1', createdAt: t, content: '用户说喜欢猫。' }])
    store.addCandidate({ id: 'c1', subjectId: 'u1', kind: 'fact', content: '用户喜欢猫。', sourceRef: 'e1', confidence: 0.5 })
    const core = new LifeCore(store, {
      async consolidate() {
        store.transitionLifecycle('u1', 'paused', { by: 'owner', reason: 'test' })
        return { promote: ['c1'], reject: [] }
      },
    })
    const result = await core.consolidate('u1')
    assert.equal(result.discarded, true)
    assert.equal(result.reason, 'lifecycle_frozen')
    assert.equal(result.promote.length, 0)
    assert.equal(store.listCandidates('u1', 'candidate').length, 1)
    assert.equal(store.listCandidates('u1', 'promoted').length, 0)
    store.close()
  }
})
