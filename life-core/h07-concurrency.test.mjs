import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LifeStore } from './index.mjs'

test('two WAL connections write and FTS survives reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-h07-'))
  const path = join(dir, 'life.db')
  const a = new LifeStore(path)
  const b = new LifeStore(path)
  a.addSubject('s1', 'test'); b.addSubject('s1', 'test')
  a.appendEpisode({ id: 'a1', subjectId: 's1', content: 'alpha orchid' })
  b.appendEpisode({ id: 'b1', subjectId: 's1', content: 'beta orchid' })
  assert.equal(a.count('episodes'), 2)
  a.close(); b.close()
  const c = new LifeStore(path)
  assert.equal(c.searchEpisodes('orchid').length, 2)
  assert.equal(c.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  c.close(); rmSync(dir, { recursive: true, force: true })
})
