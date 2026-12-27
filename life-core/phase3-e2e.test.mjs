import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { verifyBackupManifest, restoreBackup, deleteLocalData } from './maintenance.mjs'

test('Phase 3 E2E: identity, capture, encode, recall, decision, correction, backup, lifecycle and delete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-phase3-'))
  const db = join(dir, 'life.db'), backup = join(dir, 'backup.db'), restored = join(dir, 'restored.db')
  const ledger = join(dir, 'ledger.db'), hwm = join(dir, 'ledger.hwm')
  const s = new LifeStore(db)
  s.addSubject('s1', 'test')
  s.ensureGenesis({ subjectId: 's1', createdBy: 'owner', host: 'test', modelProvider: 'qianwen', modelId: 'deepseek-v4.1-flash-1214', seedHash: 'seed' })
  s.ensureIdentityContract('s1')
  s.ensureLifecycle('s1')
  const core = new LifeCore(s, DeterministicModel)
  s.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid promise', role: 'user', kind: 'user/message' })
  const encoded = await core.encodeEpisode('e1')
  assert.equal(encoded.candidateIds.length, 1)
  await core.writeDiary('s1', '2026-12-24')
  await core.reflect('s1', '2026-12-24')
  assert.equal(core.recall('orchid')[0].id, 'e1')
  s.addProspective({ id: 'p1', subjectId: 's1', content: 'remind', dueAt: 1, trigger: { type: 'time' } })
  assert.equal(core.checkProspective('s1', 2).length, 1)
  core.markProspectiveSurfaced(core.checkProspective('s1', 2))
  s.addOpenDecision({ id: 'd1', subjectId: 's1', question: 'wait', waitCondition: { type: 'user_message', args: { contains: '明天' } } })
  assert.equal(core.evaluateOpenDecisions('s1', { cue: '明天见' })[0].conditionStatus, 'true')
  assert.equal(s.correctEpisode('e1', 'orchid corrected', { reason: 'test' }), true)
  assert.equal(s.listEpisodeCorrections('e1').length, 1)
  s.backupTo(backup); s.writeBackupManifest(backup, { subjectId: 's1', reason: 'phase3-e2e' })
  assert.equal(verifyBackupManifest(backup).ok, true)
  restoreBackup(backup, restored)
  const r = new LifeStore(restored); assert.equal(r.getLifecycle('s1').state, 'active'); r.close()
  const paused = s.createOwnerAuthorization({ subjectId: 's1', action: 'active', grantedBy: 'owner', decisionCode: 'owner_request' }).authorizationId
  s.transitionLifecycle('s1', 'paused', { by: 'owner', authorizationRef: paused })
  s.transitionLifecycle('s1', 'archived', { by: 'owner', authorizationRef: paused })
  s.transitionLifecycle('s1', 'active', { by: 'owner', authorizationRef: paused })
  assert.equal(s.getLifecycle('s1').epoch, 2)
  s.close()
  const deletion = deleteLocalData({ dbPath: db, ledgerPath: ledger, hwmPath: hwm, backupPaths: [backup, restored], reason: 'phase3-e2e-delete', internal: true })
  assert.equal(deletion.ledgerSeq, 1)
  assert.equal(existsSync(db), false)
  assert.equal(existsSync(backup), false)
  assert.equal(existsSync(ledger), true)
  assert.ok(deletion.uncontrolled.includes('provider-side-copies'))
  rmSync(dir, { recursive: true, force: true })
})
