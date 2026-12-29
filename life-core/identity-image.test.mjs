/**
 * v2.26.0 按需视觉注入（identity-image）：cue 判定 + 形象图读取（只认文件名，不认路径）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isIdentityImageCue, loadIdentityImage, isSafeIdentityImageName } from './identity-image.mjs'

test('isIdentityImageCue: questions about its looks / picture match', () => {
  for (const text of [
    '你长什么样？', '你长啥样', '你什么样子', '你的长相是什么', '给我看看你的形象图', '你的头像呢',
    '给我看你的照片', '看看你自己样子', '你生得什么样', '大肥鱼长什么样', 'what do you look like?',
  ]) {
    assert.equal(isIdentityImageCue(text), true, `should match: ${text}`)
  }
})

test('isIdentityImageCue: ordinary talk is not a cue (这样子 / 照片话题 / 长句)', () => {
  for (const text of ['今天这样子吧', '你觉得这样子好不好', '把照片删了', '这是一张照片', '今天天气不错', '', '啊'.repeat(400)]) {
    assert.equal(isIdentityImageCue(text), false, `should not match: ${text.slice(0, 20)}`)
  }
})

test('loadIdentityImage: reads a jpg from the root with its media type; path-ish names refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-id-image-'))
  try {
    writeFileSync(join(dir, 'identity-avatar.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]))
    const out = loadIdentityImage({ root: dir, name: 'identity-avatar.jpg' })
    assert.ok(out && out.data.length === 7)
    assert.equal(out.mediaType, 'image/jpeg')
    assert.equal(out.name, 'identity-avatar.jpg')
    assert.equal(out.data[0], 0xff)
    assert.equal(loadIdentityImage({ root: dir, name: '../life.db' }), null)
    assert.equal(loadIdentityImage({ root: dir, name: 'sub/identity-avatar.jpg' }), null)
    assert.equal(loadIdentityImage({ root: dir, name: '' }), null)
    assert.equal(loadIdentityImage({ root: dir, name: 'nope.jpg' }), null)
    assert.equal(isSafeIdentityImageName('identity-avatar.webp'), true)
    assert.equal(isSafeIdentityImageName('a..b.jpg'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.29: loadIdentityImage accepts a 3MB image (guard is 5MB)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-id-image-big-'))
  try {
    writeFileSync(join(dir, 'big.jpg'), Buffer.alloc(3 * 1024 * 1024, 1))
    const out = loadIdentityImage({ root: dir, name: 'big.jpg' })
    assert.ok(out, '3MB image is under the 5MB guard')
    assert.equal(out.data.length, 3 * 1024 * 1024)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
