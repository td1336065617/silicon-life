import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeStore } from '../life-core/index.mjs'
import { captureSessionEvent, messageText } from './capture.js'

test('captures user/assistant text and skips tool results', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  const user = { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'hello' }] } }
  const assistant = { type: 'assistant/message', seq: 2, data: { turn: 1, message: { content: [{ type: 'text', text: 'hi' }] } } }
  const tool = { type: 'tool/result', seq: 3, data: { turn: 1, message: { content: [{ type: 'text', text: 'result' }] } } }
  assert.equal(captureSessionEvent(store, 's1', 'sess1', user), true)
  assert.equal(captureSessionEvent(store, 's1', 'sess1', assistant), true)
  assert.equal(captureSessionEvent(store, 's1', 'sess1', tool), false)
  assert.equal(store.count('episodes'), 2)
  assert.equal(messageText(user.data), 'hello')
  assert.equal(store.listEpisodes('s1').length, 2)
  store.close()
})

test('skips injected system-reminder user messages', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  const event = { type: 'user/message', seq: 9, data: { content: [{ type: 'text', text: '<system-reminder>runtime</system-reminder>' }] } }
  assert.equal(captureSessionEvent(store, 's1', 'sess1', event), false)
  assert.equal(store.count('episodes'), 0)
  store.close()
})

test('goal_round driver prompts are not captured as user memory', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  const event = { type: 'user/message', seq: 10, data: { content: [{ type: 'text', text: '<goal_round> objective ' }] } }
  assert.equal(captureSessionEvent(store, 's1', 'sess1', event), false)
  store.close()
})

test('automation anchors are not captured as user memory', () => {
  const store = new LifeStore(':memory:')
  store.addSubject('s1', 'test')
  for (const text of ['[V4.1-Flash State Anchor | step=1]', '[Turn Delivery Gate]', '[METER | ctx=1]']) {
    const event = { type: 'user/message', seq: 20, data: { content: [{ type: 'text', text }] } }
    assert.equal(captureSessionEvent(store, 's1', 'sess1', event), false)
  }
  store.close()
})
