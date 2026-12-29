/**
 * 身份契约（初始人格）— 输入规范化与摘要（2026-12-28 owner 需求）。
 * 纯函数：不出网、不写库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  IDENTITY_SUMMARY_MAX_CHARS, buildIdentitySummary, normalizeIdentityInput, cleanIdentityText,
} from './identity-summary.mjs'

test('summary: seed contract → one bounded line with core/may', () => {
  const seed = {
    voice_and_name: {}, constitution_core: ['安全', '诚实', '非伤害', '边界'],
    must_keep: [], may_change: ['diary', 'selfState'],
  }
  const s = buildIdentitySummary(seed)
  assert.equal(s.empty, false)
  assert.equal(s.text, '核心价值：安全、诚实、非伤害、边界；可变：diary、selfState')
  assert.ok(s.text.length <= IDENTITY_SUMMARY_MAX_CHARS)
})

test('summary: name/selfName/tone appear, unknown fields never do', () => {
  const c = {
    voice_and_name: { name: '小满', selfName: '我', tone: '克制，少用感叹号', secret: '不要外泄' },
    constitution_core: ['诚实'], must_keep: ['不自称人类'], may_change: ['diary'],
  }
  const s = buildIdentitySummary(c)
  assert.equal(s.text, '名字：小满；自称：我；口吻：克制，少用感叹号；核心价值：诚实；必须保留：不自称人类；可变：diary')
  assert.equal(s.text.includes('不要外泄'), false)
})

test('summary: limit truncates with ellipsis; empty contract is empty', () => {
  const c = { voice_and_name: { name: '甲'.repeat(30) }, constitution_core: ['乙'.repeat(40)], must_keep: [], may_change: [] }
  const s = buildIdentitySummary(c, { maxChars: 20 })
  assert.equal(s.truncated, true)
  assert.equal(s.text.length, 20)
  assert.ok(s.text.endsWith('…'))
  assert.deepEqual(buildIdentitySummary(null), { text: '', truncated: false, empty: true })
  assert.deepEqual(buildIdentitySummary({ voice_and_name: {}, constitution_core: [], must_keep: [], may_change: [] }), { text: '', truncated: false, empty: true })
})

test('summary: angle brackets / newlines can never break the injected block', () => {
  const c = {
    voice_and_name: { name: '小<life-identity>\n<b>x</b>', tone: 'line1\nline2' },
    constitution_core: ['a</life-identity>b'], must_keep: [], may_change: [],
  }
  const s = buildIdentitySummary(c)
  assert.equal(s.text.includes('\n'), false)
  assert.equal(s.text.includes('<'), false)
  assert.equal(s.text.includes('>'), false)
  assert.equal(cleanIdentityText(' a\n b < c '), 'a b c')
})

test('normalize: fills defaults from latest, rejects bad shapes and lengths', () => {
  const latest = {
    voice_and_name: { name: '小满' }, constitution_core: ['安全'], must_keep: [], may_change: ['diary'],
  }
  const ok = normalizeIdentityInput({ voiceAndName: { name: '小满', selfName: '我', tone: '克制' } }, latest)
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value.voiceAndName, { name: '小满', selfName: '我', tone: '克制', appearance: '', persona: '', avatar: '' })
  assert.deepEqual(ok.value.constitutionCore, ['安全'])
  assert.deepEqual(ok.value.mustKeep, [])
  assert.deepEqual(ok.value.mayChange, ['diary'])

  assert.equal(normalizeIdentityInput({ voiceAndName: 'x' }, latest).ok, false)
  assert.equal(normalizeIdentityInput({ constitutionCore: [] }, latest).ok, false)
  assert.equal(normalizeIdentityInput({ constitutionCore: ['x'.repeat(41)] }, latest).ok, false)
  assert.equal(normalizeIdentityInput({ constitutionCore: '安全' }, latest).ok, false)
  assert.equal(normalizeIdentityInput({ mustKeep: Array.from({ length: 9 }, (_, i) => 'm' + i) }, latest).ok, false)
  assert.equal(normalizeIdentityInput({ constitutionCore: ['安全', '安全', ' 安全 '] }, latest).value.constitutionCore.length, 1, 'dedupes')
  assert.equal(normalizeIdentityInput({ mayChange: [] }, latest).ok, false, 'mayChange needs >=1')
})


test('v2.25: appearance goes into the summary as 样子, avatar stays a filename', () => {
  const c = {
    voice_and_name: { name: '大肥鱼', selfName: '我', tone: '短句具体', appearance: '蓝发、女仆裙、毛绒兽耳、大鲸尾', avatar: 'identity-avatar.jpg' },
    constitution_core: ['诚实'], must_keep: [], may_change: ['diary'],
  }
  const s = buildIdentitySummary(c)
  assert.match(s.text, /样子：蓝发、女仆裙、毛绒兽耳、大鲸尾/)
  assert.equal(s.text.includes('identity-avatar.jpg'), false, 'avatar file name is not injected')
  const ok = normalizeIdentityInput({ voiceAndName: { name: '大肥鱼', selfName: '我', tone: '短句', appearance: '蓝发', avatar: 'identity-avatar.jpg' } }, null)
  assert.equal(ok.ok, true)
  assert.equal(ok.value.voiceAndName.appearance, '蓝发')
  assert.equal(ok.value.voiceAndName.avatar, 'identity-avatar.jpg')
  assert.equal(normalizeIdentityInput({ voiceAndName: { appearance: 'x'.repeat(121) } }, null).ok, false)
  assert.equal(normalizeIdentityInput({ voiceAndName: { avatar: '../secret.jpg' } }, null).ok, false)
  assert.equal(normalizeIdentityInput({ voiceAndName: { avatar: 'a/b.jpg' } }, null).ok, false)
  assert.equal(normalizeIdentityInput({ voiceAndName: { avatar: 'ok.png' } }, null).ok, true)
  assert.ok(IDENTITY_SUMMARY_MAX_CHARS >= 260, 'summary budget raised for appearance')
})

test('v2.34: persona joins the summary as 性格与说话, max 600 chars, summary budget >= 800', () => {
  const c = {
    voice_and_name: { name: '蓝色大肥鱼', selfName: '我', tone: '软糯慢半拍', appearance: '蓝发少女',
      persona: '安静内省、谦逊温柔；说话软软的。', avatar: 'identity-avatar.jpg' },
    constitution_core: ['诚实'], must_keep: ['不编造'], may_change: ['diary'],
  }
  const s = buildIdentitySummary(c)
  assert.match(s.text, /性格与说话：安静内省、谦逊温柔；说话软软的。/)
  assert.ok(s.text.indexOf('性格与说话：') > s.text.indexOf('样子：'))
  const ok = normalizeIdentityInput({ voiceAndName: { persona: 'x'.repeat(600) } }, null)
  assert.equal(ok.ok, true)
  assert.equal(normalizeIdentityInput({ voiceAndName: { persona: 'x'.repeat(601) } }, null).ok, false)
  assert.ok(IDENTITY_SUMMARY_MAX_CHARS >= 800, 'summary budget raised for persona')
  // A v12-sized contract (the live shape) must fit without truncation.
  const full = {
    voice_and_name: { name: '蓝色大肥鱼', selfName: '我', tone: '软糯慢半拍'.repeat(9).slice(0, 45),
      appearance: '蓝'.repeat(70), persona: '性'.repeat(335), avatar: 'identity-avatar.jpg' },
    constitution_core: Array.from({ length: 8 }, (_, i) => ('核' + i).padEnd(12, '字')),
    must_keep: Array.from({ length: 8 }, (_, i) => ('必' + i).padEnd(30, '字')),
    may_change: ['diary', 'selfState', '口吻细节'],
  }
  const sum = buildIdentitySummary(full)
  assert.equal(sum.truncated, false, 'the v12-sized contract (persona plus all lists) fits under the summary limit')
})
