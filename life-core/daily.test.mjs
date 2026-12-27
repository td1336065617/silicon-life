import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { runDailyMaintenance } from './daily.mjs'

test('daily maintenance is idempotent within a day', async () => {
  const store = new LifeStore(':memory:')
  const core = new LifeCore(store, DeterministicModel)
  store.addSubject('s1', 'test')
  const now = Date.now()
  const d = new Date(now)
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'orchid', createdAt: now })
  const first = await runDailyMaintenance({ store, core, subjectId: 's1', day })
  const second = await runDailyMaintenance({ store, core, subjectId: 's1', day })
  assert.equal(first.reflected, true)
  assert.equal(second.reflected, false)
  assert.equal(store.count('diary_entries'), 1)
  assert.equal(store.count('reflections'), 1)
  assert.equal(store.count('self_state_versions'), 1)
  store.close()
})

test('daily maintenance survives reopen and is idempotent across days', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'life-daily-'))
  const path = join(dir, 'life.db')
  const dayOf = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` }
  const t1 = Date.now() - 25 * 3600 * 1000
  const t2 = Date.now()
  let s = new LifeStore(path)
  s.addSubject('s1', 'test')
  s.appendEpisode({ id: 'e1', subjectId: 's1', content: 'day1', createdAt: t1 })
  await runDailyMaintenance({ store: s, core: new LifeCore(s, DeterministicModel), subjectId: 's1', day: dayOf(t1) })
  s.close()
  s = new LifeStore(path)
  await runDailyMaintenance({ store: s, core: new LifeCore(s, DeterministicModel), subjectId: 's1', day: dayOf(t1) })
  s.appendEpisode({ id: 'e2', subjectId: 's1', content: 'day2', createdAt: t2 })
  await runDailyMaintenance({ store: s, core: new LifeCore(s, DeterministicModel), subjectId: 's1', day: dayOf(t2) })
  assert.equal(s.count('diary_entries'), 2)
  assert.equal(s.count('reflections'), 2)
  assert.equal(s.count('self_state_versions'), 2)
  s.close(); rmSync(dir, { recursive: true, force: true })
})
