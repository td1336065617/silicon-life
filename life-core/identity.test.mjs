import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'

test('genesis is unique and identity contract versions are chained', () => {
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test')
  const g = s.createGenesis({ subjectId: 's1', createdBy: 'owner', host: 'local', modelProvider: 'qianwen', modelId: 'deepseek-v4.1-flash-1214', seedHash: 'seed-hash' })
  assert.match(g.recordHash, /^[a-f0-9]{64}$/)
  assert.throws(() => s.createGenesis({ subjectId: 's1' }), /already exists/)
  const c1 = s.createIdentityContract({ subjectId: 's1', voiceAndName: { name: '小硅' }, approvedBy: 'owner' })
  assert.throws(() => s.createIdentityContract({ subjectId: 's1', mustKeep: ['名称'] }), /owner approval/)
  const c2 = s.createIdentityContract({ subjectId: 's1', mustKeep: ['名称'], approvedBy: 'owner', auditRef: 'test' })
  assert.equal(c1.version, 1); assert.equal(c2.version, 2)
  assert.equal(s.getIdentityContract('s1').previous_version_hash, c1.contractHash)
  assert.equal(s.db.prepare('SELECT status FROM identity_contracts WHERE contract_id = ?').get(c1.contractId).status, 'superseded')
  s.close()
})

test('seed activation creates seed backup before active and first-day disclosure is once', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'life-bootstrap-'))
  const s = new LifeStore(join(dir, 'life.db'))
  s.addSubject('s1', 'test')
  s.createGenesis({ subjectId: 's1', seedHash: 'seed' })
  s.createIdentityContract({ subjectId: 's1' })
  s.initLifecycle('s1')
  const result = s.bootstrapLifecycle('s1', { seedBackupDir: join(dir, 'backups') })
  assert.equal(result.lifecycle.state, 'active')
  assert.ok(existsSync(result.seedBackup))
  assert.equal(s.hasFirstDayDisclosure('s1'), false)
  s.markFirstDayDisclosure('s1')
  assert.equal(s.hasFirstDayDisclosure('s1'), true)
  s.close(); rmSync(dir, { recursive: true, force: true })
})
