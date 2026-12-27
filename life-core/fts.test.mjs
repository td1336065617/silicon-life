import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'

test('FTS search treats brackets and quotes as literal text', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  store.appendEpisode({ id: 'e1', subjectId: 's1', content: 'literal [goal_round] "quoted" text' })
  assert.equal(store.searchEpisodes('[goal_round]').length, 1)
  assert.equal(store.searchEpisodes('"quoted"').length, 1)
  assert.equal(store.searchEpisodes('').length, 0)
  store.close()
})
