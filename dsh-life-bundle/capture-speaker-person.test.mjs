/**
 * v2.46.0 初遇自动建档：speakerIdFromMessageMeta / speakerNameFromMessageMeta。
 * 普通 DSH 消息（source.kind='user'，没有 qq/speaker 字段）→ null（不触发建档）；
 * QQ 插件把 sender 的 QQ 号写进 source（speakerId/senderId/userId/qq…）→ 取到号。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { speakerIdFromMessageMeta, speakerNameFromMessageMeta } from './capture.js'

test('v2.46.0: 普通用户消息没有说话人身份 → null（不建档）', () => {
  assert.equal(speakerIdFromMessageMeta({ source: { kind: 'user', rpcId: 'r1', clientTimeZone: 'Asia/Shanghai' } }), null)
  assert.equal(speakerIdFromMessageMeta({ role: 'user', content: [] }), null)
  assert.equal(speakerIdFromMessageMeta(null), null)
  assert.equal(speakerNameFromMessageMeta({ source: { kind: 'user', rpcId: 'r1' } }), '')
})

test('v2.46.0: QQ 插件把 QQ 号放进 source/meta 的任一常见字段 → 取到', () => {
  assert.equal(speakerIdFromMessageMeta({ source: { kind: 'user', speakerId: '1000000001' } }), '1000000001')
  assert.equal(speakerIdFromMessageMeta({ source: { senderId: 1000000002 } }), '1000000002')
  assert.equal(speakerIdFromMessageMeta({ source: { userId: 'u-3' } }), 'u-3')
  assert.equal(speakerIdFromMessageMeta({ source: { qq: '1000000004' } }), '1000000004')
  assert.equal(speakerIdFromMessageMeta({ meta: { fromId: 'g-5' } }), 'g-5')
  assert.equal(speakerIdFromMessageMeta({ speakerId: '1000000006' }), '1000000006')
  assert.equal(speakerIdFromMessageMeta({ source: { speakerId: '  ' } }), null)
})

test('v2.46.0: 说话人显示名（拿不到 → 空串）', () => {
  assert.equal(speakerNameFromMessageMeta({ source: { speakerId: '1', speakerName: '小明' } }), '小明')
  assert.equal(speakerNameFromMessageMeta({ source: { senderId: '1', senderName: '小红' } }), '小红')
  assert.equal(speakerNameFromMessageMeta({ source: { senderId: '1', nickname: '阿青' } }), '阿青')
  assert.equal(speakerNameFromMessageMeta({ source: { senderId: '1' } }), '')
})
