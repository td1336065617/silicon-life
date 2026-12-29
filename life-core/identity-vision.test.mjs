/**
 * v2.26.0 形象图自动识别（identity-vision）：纯函数 + 可注入 fetch，不联网。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  describeIdentityAppearance, normalizeAppearanceText, readVisionKey, IDENTITY_VISION_MAX_CHARS,
} from './identity-vision.mjs'

test('normalizeAppearanceText: strips quotes / prefix, folds whitespace, truncates to 120 chars', () => {
  assert.equal(normalizeAppearanceText('  「蓝发女仆装」 '), '蓝发女仆装')
  assert.equal(normalizeAppearanceText('外观：深蓝长发\n蓝眼'), '深蓝长发 蓝眼')
  const long = '鱼'.repeat(200)
  assert.equal([...normalizeAppearanceText(long)].length, IDENTITY_VISION_MAX_CHARS)
  assert.equal(normalizeAppearanceText(null), '')
})

test('describeIdentityAppearance: posts an image_url data URL and returns the model text', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '蓝发女仆装，鲸尾。' } }] }) }
  }
  const out = await describeIdentityAppearance({ base64: 'AAAA', mediaType: 'image/png', fetchImpl, key: 'test-key' })
  assert.deepEqual(out, { ok: true, text: '蓝发女仆装，鲸尾。' })
  assert.equal(seen.init.method, 'POST')
  const part = seen.body.messages[0].content[1]
  assert.equal(part.type, 'image_url')
  assert.equal(part.image_url.url, 'data:image/png;base64,AAAA')
  assert.ok(seen.body.max_tokens >= 1000, 'reasoning tokens need headroom')
})

test('describeIdentityAppearance: degrades without throwing (http error / empty content / disabled)', async () => {
  const http500 = async () => ({ ok: false, status: 500, json: async () => ({}) })
  assert.deepEqual(await describeIdentityAppearance({ base64: 'AAAA', fetchImpl: http500, key: 'k' }),
    { ok: false, error: 'vision_http_500' })
  const empty = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '   ' } }] }) })
  assert.deepEqual(await describeIdentityAppearance({ base64: 'AAAA', fetchImpl: empty, key: 'k' }),
    { ok: false, error: 'vision_empty' })
  assert.deepEqual(await describeIdentityAppearance({ base64: '', key: 'k' }), { ok: false, error: 'image_missing' })

  const old = process.env.LIFE_VISION_ENABLED
  process.env.LIFE_VISION_ENABLED = '0'
  try {
    assert.deepEqual(await describeIdentityAppearance({ base64: 'AAAA', key: 'k' }),
      { ok: false, error: 'vision_disabled' })
  } finally {
    if (old === undefined) delete process.env.LIFE_VISION_ENABLED
    else process.env.LIFE_VISION_ENABLED = old
  }
})

test('readVisionKey reads QIANWEN_API_KEY from the credentials yaml refs; missing file → empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-vision-key-'))
  try {
    const file = join(dir, '.credentials.yaml')
    writeFileSync(file, 'refs:\n  QIANWEN_API_KEY: sk-test-123\n  OTHER: x\n', 'utf8')
    assert.equal(readVisionKey(file), 'sk-test-123')
    writeFileSync(file, 'refs:\n  OTHER: x\n', 'utf8')
    assert.equal(readVisionKey(file), '')
    assert.equal(readVisionKey(join(dir, 'missing.yaml')), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
