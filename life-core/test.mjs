import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'life-core-'))
  return { dir, s: new LifeStore(join(dir, 'life.db')) }
}

test('schema and episode FTS insert/search', () => {
  const { dir, s } = store()
  s.addSubject('s1', 'test')
  s.addSource({ id: 'src1', sourceKind: 'user', trust: 'trusted', sensitivity: 'normal' })
  assert.equal(s.appendEpisode({ id: 'e1', subjectId: 's1', content: 'remember the orchid promise', sourceId: 'src1' }).inserted, true)
  assert.equal(s.appendEpisode({ id: 'e1', subjectId: 's1', content: 'duplicate' }).inserted, false)
  const hits = s.searchEpisodes('orchid')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].id, 'e1')
  assert.equal(s.count('episodes'), 1)
  s.close(); rmSync(dir, { recursive: true, force: true })
})

test('A3 tables accept candidate, diary, reflection, self state, prospective and trace', () => {
  const { dir, s } = store()
  s.addCandidate({ id: 'c1', subjectId: 's1', kind: 'promise', content: 'orchid promise', sourceRef: 'e1' })
  assert.equal(s.listCandidates('s1').length, 1)
  s.addDiary({ id: 'd1', subjectId: 's1', day: '2026-12-23', text: '今天记住了一个承诺。', sourceRefs: ['e1'] })
  s.addReflection({ id: 'r1', subjectId: 's1', day: '2026-12-23', text: '我注意到承诺会被保存。', beforeState: 'v0', afterState: 'v1' })
  s.addSelfState({ id: 'ss1', subjectId: 's1', version: 1, text: '我倾向于记得承诺。', diff: { added: ['promise'] } })
  s.addProspective({ id: 'p1', subjectId: 's1', content: '提醒 orchid promise', trigger: { kind: 'time', at: 1 }, dueAt: 1 })
  s.addRecallTrace({ id: 'tr1', sessionId: 'sess', turnId: 't1', cue: ['orchid'], candidateIds: ['e1'], selectedIds: ['e1'], injectedIds: ['e1'] })
  assert.equal(s.count('encoding_candidates'), 1)
  assert.equal(s.count('diary_entries'), 1)
  assert.equal(s.count('reflections'), 1)
  assert.equal(s.count('self_state_versions'), 1)
  assert.equal(s.count('prospective_items'), 1)
  assert.equal(s.count('recall_traces'), 1)
  s.close(); rmSync(dir, { recursive: true, force: true })
})
