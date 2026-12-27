import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from './index.mjs'

test('sandbox items and habit patterns can be stored, listed, updated and deleted', () => {
  const s = new LifeStore(':memory:')
  s.addSubject('s1', 'test')
  const note = s.addSandboxItem({ subjectId: 's1', kind: 'note', content: '写一个注记' })
  assert.equal(s.listSandboxItems('s1').length, 1)
  assert.equal(s.updateSandboxItem(note.id, { status: 'done' }), true)
  assert.equal(s.listSandboxItems('s1', 'done').length, 1)
  assert.equal(s.deleteSandboxItem(note.id), true)
  assert.equal(s.listSandboxItems('s1').length, 0)
  const habit = s.addHabitPattern({ subjectId: 's1', cue: '早上', action: '看消息', result: '清醒' })
  assert.equal(s.listHabitPatterns('s1').length, 1)
  assert.equal(s.deleteHabitPattern(habit.id), true)
  s.close()
})
