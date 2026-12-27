import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import { verifyBackup, restoreBackup, deleteLocalData } from './maintenance.mjs'

test('life-core lifecycle: capture -> A3 tables -> backup/restore -> delete/ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-core-lifecycle-'))
  const dbPath = join(dir, 'life.db')
  const backupPath = join(dir, 'backup.db')
  const restoredPath = join(dir, 'restored.db')
  const ledgerPath = join(dir, 'ledger.db')
  const hwmPath = join(dir, 'ledger.hwm')
  const s = new LifeStore(dbPath)
  s.addSubject('s1', 'test')
  s.addSource({ id: 'src1', sourceKind: 'user', trust: 'trusted', sensitivity: 'normal' })
  s.appendEpisode({ id: 'e1', subjectId: 's1', sessionId: 'sess1', turnId: 't1', seq: 1, content: 'remember orchid promise', sourceId: 'src1' })
  s.addCandidate({ id: 'c1', subjectId: 's1', kind: 'commitment', content: 'remember orchid promise', sourceRef: 'e1' })
  s.addDiary({ id: 'd1', subjectId: 's1', day: '2026-12-23', text: '今天记住了一个承诺。', sourceRefs: ['e1'] })
  s.addReflection({ id: 'r1', subjectId: 's1', day: '2026-12-23', text: '我注意到承诺会被保存。', beforeState: 'v0', afterState: 'v1' })
  s.addSelfState({ id: 'ss1', subjectId: 's1', version: 1, text: '我倾向于记得承诺。', diff: { added: ['promise'] } })
  s.addProspective({ id: 'p1', subjectId: 's1', content: '提醒承诺', trigger: { kind: 'time', at: 1 }, dueAt: 1 })
  s.addRecallTrace({ id: 'tr1', sessionId: 'sess1', turnId: 't1', cue: ['orchid'], candidateIds: ['e1'], selectedIds: ['e1'], injectedIds: ['e1'] })
  assert.equal(s.searchEpisodes('orchid').length, 1)
  assert.equal(s.count('diary_entries'), 1)
  assert.equal(s.count('reflections'), 1)
  assert.equal(s.count('self_state_versions'), 1)
  assert.equal(s.count('prospective_items'), 1)
  assert.equal(s.count('recall_traces'), 1)

  const backup = s.backupTo(backupPath)
  assert.equal(backup.hash.length, 64)
  assert.equal(verifyBackup(backupPath).ok, true)
  restoreBackup(backupPath, restoredPath)
  const restored = new LifeStore(restoredPath)
  assert.equal(restored.count('episodes'), 1)
  assert.equal(restored.count('diary_entries'), 1)
  restored.close()
  s.close()

  const deleted = deleteLocalData({ dbPath, ledgerPath, hwmPath, backupPaths: [backupPath], reason: 'e2e_delete', internal: true })
  assert.equal(deleted.ledgerSeq, 1)
  assert.equal(existsSync(dbPath), false)
  assert.equal(existsSync(backupPath), false)
  assert.match(readFileSync(ledgerPath, 'utf8'), /tombstone/)
  rmSync(dir, { recursive: true, force: true })
})
