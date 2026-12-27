/**
 * Batch 5 FR-28 / UI copy gates (3210 page + DSH client):
 *  - New 3210 sections and the client never show internal ids or the banned
 *    vocabulary (夜间整理/睡眠/做梦/潜意识/脑区/向量库/嵌入覆盖率).
 *  - Required human phrases exist: "语义索引：N%", "试运行不会改动任何数据。",
 *    empty states, the change card and the restore-original action.
 *  - turn-tail copy NEVER says "记下 N 条待整理".
 *  - B8 (v0.8 audit): the whole visible HTML **and** the page JS are scanned
 *    (no slice, BANNED_IDS included) and never say "SQLite" or an internal id
 *    (FR-25/28 copy rule). The old "exactly two SQLite" assertion is replaced
 *    by this stronger gate.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MESSAGES } from './i18n.mjs'

const uiSource = readFileSync(new URL('./ui.mjs', import.meta.url), 'utf8')
const clientSource = readFileSync(new URL('../dsh-life-bundle/client.js', import.meta.url), 'utf8')

const BANNED_ZH = ['夜间整理', '睡眠', '做梦', '潜意识', '脑区', '向量库', '嵌入覆盖率']
const BANNED_IDS = ['memory_entries', 'sleep_runs', 'background_sleep', 'sqlite', 'vector']

// B8: scan the WHOLE page — visible HTML (from <body>) and every byte of the
// page <script> block — with no slice and BANNED_IDS applied to the JS too.
const bodyStart = uiSource.indexOf('<body')
const scriptStart = uiSource.indexOf('<script>', bodyStart)
const scriptEnd = uiSource.indexOf('</script>', scriptStart)
assert.ok(bodyStart > 0 && scriptStart > bodyStart && scriptEnd > scriptStart, 'page body + script must exist')
const newHtml = uiSource.slice(bodyStart, scriptStart)
const newJs = uiSource.slice(scriptStart, scriptEnd)
// FR-50: visible copy now lives in the zh dictionary and is rendered through
// tr()/T(); include every zh interface value so the copy gates still scan the
// exact text a zh page shows (dictionary values are part of the page contract).
const pageSource = `${newHtml}\n${newJs}\n${Object.values(MESSAGES.zh).join('\n')}`

test('3210 visible HTML + page JS have no banned words / internal ids', () => {
  for (const word of BANNED_ZH) assert.equal(pageSource.includes(word), false, `page must not contain ${word}`)
  for (const id of BANNED_IDS) assert.equal(pageSource.includes(id), false, `page must not contain ${id}`)
})

test('3210 page never names SQLite and the banner copy stays neutral (B8)', () => {
  assert.equal(pageSource.includes('SQLite'), false, 'visible HTML + page JS must not say SQLite')
  assert.ok(pageSource.includes('本地记忆库'), 'neutral wording is present')
})

test('3210 page has no banned Chinese copy (API paths are not copy)', () => {
  assert.equal(/记下[^'"]*待整理/.test(uiSource), false)
})

test('3210 page carries the required human phrases', () => {
  for (const text of [
    '语义索引：', '安静整理偶尔会把最近的摘要交给云端模型；语义索引只在本机做；可随时一键关闭。',
    '直接关', '未设置（默认关闭）',
    '试运行不会改动任何数据。', '这里还没有长期记忆；候选审核通过后会出现在这里。',
    '先挑 10 条高可信候选看看', '还没有日记或反思。', '还没有整理记录。今晚安静时会第一次整理。',
    '恢复原值', '查看详情', '以前记作：', '前值已随来源删除', '没有待判候选。',
  ]) assert.ok(pageSource.includes(text), `3210 must include: ${text}`)
  assert.ok(uiSource.includes('id="healthStrip"'))
  assert.ok(uiSource.includes('id="entryCards"'))
  assert.ok(uiSource.includes('id="timelineGrouped"'))
  assert.ok(uiSource.includes('id="quietEnabled"'))
  assert.ok(uiSource.includes('id="turnTailMode"'))
})

test('client.js: banned words absent, turn-tail never says 待整理, required phrases present', () => {
  for (const word of BANNED_ZH) assert.equal(clientSource.includes(word), false, `client must not contain ${word}`)
  for (const id of ['memory_entries', 'sleep_runs', 'background_sleep']) {
    assert.equal(clientSource.includes(id), false, `client must not expose ${id}`)
  }
  assert.equal(/记下[^'"`]*待整理/.test(clientSource), false, 'turn-tail must never show "记下 N 条待整理"')
  assert.equal(/待整理/.test(clientSource), false)
  for (const text of [
    '语义索引：', '试运行不会改动任何数据。', '这里还没有长期记忆；候选审核通过后会出现在这里。',
    '先挑 10 条高可信候选看看', '还没有日记或反思。', '还没有整理记录。今晚安静时会第一次整理。',
    '恢复原值', '以前记作：', '前值已随来源删除', '没有待判候选。', '清除筛选',
    '带入了 ', '条旧记忆', 'conversation.chat.turnTail',
  ]) assert.ok(clientSource.includes(text), `client must include: ${text}`)
})
