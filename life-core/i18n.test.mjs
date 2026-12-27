/**
 * v1.0 batch 5 (FR-50; NFR-24) — zh/en dictionary source of truth, locale
 * resolution, key alignment with the DSH panel's shared keys, en interface
 * strings with zero Chinese (proper names whitelisted; user content is never a
 * translation unit), and the 3210 locale switch wired to ui-settings.json.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LOCALES, DEFAULT_LOCALE, FALLBACK_LOCALE, SHARED_KEYS, MESSAGES, PROPER_NAMES,
  t, resolveLocale, missingKeys, extraKeys, hasCjk,
} from './i18n.mjs'
import {
  readUiSettings, writeUiSettings, publicSettings, resolveUiLocale,
} from './observability.mjs'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const UI_TOKEN = 'ui-i18n-test-token-2026'

/** Strip whitelisted proper names before scanning an interface string. */
function stripProperNames(value) {
  let out = String(value ?? '')
  for (const name of PROPER_NAMES) out = out.split(name).join('')
  return out
}

test('only zh and en exist: zh default, en fallback, no third language', () => {
  assert.deepEqual([...LOCALES], ['zh', 'en'])
  assert.equal(DEFAULT_LOCALE, 'zh')
  assert.equal(FALLBACK_LOCALE, 'en')
  assert.deepEqual(Object.keys(MESSAGES).sort(), ['en', 'zh'])
  assert.equal(Object.keys(MESSAGES.en).length, Object.keys(MESSAGES.zh).length)
})

test('zh has no missing keys and en has exactly the same key set (no extras)', () => {
  assert.deepEqual(missingKeys('zh'), [])
  assert.deepEqual(missingKeys('en'), [])
  assert.deepEqual(extraKeys('zh'), [])
  assert.deepEqual(extraKeys('en'), [])
  for (const [key, value] of Object.entries(MESSAGES.zh)) {
    assert.equal(typeof value, 'string', key)
    assert.ok(value.length > 0, `${key} must have zh text`)
  }
})

test('en interface strings carry zero Chinese once proper names are whitelisted', () => {
  for (const [key, value] of Object.entries(MESSAGES.en)) {
    const stripped = stripProperNames(value)
    assert.equal(hasCjk(stripped), false, `en key ${key} leaks Chinese: ${value}`)
  }
  // Sanity: the scanner does reject Chinese in an interface value unless whitelisted.
  assert.equal(hasCjk('保存'), true)
  assert.equal(hasCjk(stripProperNames('中文')), false)
})

test('t(): zh value, unknown-locale fallback, en fallback for a missing key, literal last resort, interpolation', () => {
  assert.equal(t('zh', 'tab.memories'), '记忆')
  assert.equal(t('en', 'tab.memories'), 'Memories')
  assert.equal(t('zh', 'app.title'), '生命记忆')
  assert.equal(t('en', 'app.title'), 'Life Memory')
  // Unknown locale resolves to the zh default.
  assert.equal(t('fr', 'tab.memories'), '记忆')
  // A key present only in en falls back to en (never returns undefined).
  const partial = { zh: { 'a.only-zh': '仅中文' }, en: { 'a.only-zh': 'en only', 'a.only-en': 'English only' } }
  assert.equal(t('zh', 'a.only-en', {}, partial), 'English only')
  // Missing everywhere -> the key itself, never a throw.
  assert.equal(t('en', 'no.such.key'), 'no.such.key')
  assert.equal(t('zh', 'a.only-zh', {}, partial), '仅中文')
  // Placeholders survive translation.
  assert.equal(t('zh', 'import.preview.deleted', { n: 3 }), '已删除 3 条，不会恢复')
  assert.equal(t('en', 'import.preview.deleted', { n: 3 }), '3 deleted item(s) will not be restored')
  assert.equal(t('en', 'import.preview.deleted', {}), '{n} deleted item(s) will not be restored')
})

test('resolveLocale: explicit value wins, browser language is only a suggestion, default is zh', () => {
  assert.equal(resolveLocale('en'), 'en')
  assert.equal(resolveLocale('ZH'), 'zh')
  assert.equal(resolveLocale('en', { acceptLanguage: 'zh-CN,zh;q=0.9' }), 'en')
  assert.equal(resolveLocale('', { acceptLanguage: 'en-US,en;q=0.9' }), 'en')
  assert.equal(resolveLocale('', { acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8' }), 'zh')
  assert.equal(resolveLocale('', { acceptLanguage: 'fr-FR,fr;q=0.9' }), 'zh')
  assert.equal(resolveLocale(null), 'zh')
  assert.equal(resolveLocale('fr'), 'zh')
})

test('SHARED_KEYS are present in both life-core locales and the en values stay untranslated only for proper names', () => {
  for (const key of SHARED_KEYS) {
    assert.ok(Object.hasOwn(MESSAGES.zh, key), `zh missing shared key ${key}`)
    assert.ok(Object.hasOwn(MESSAGES.en, key), `en missing shared key ${key}`)
  }
  // Proper names are the same in both locales (never translated).
  assert.equal(MESSAGES.zh['settings.locale.en'], 'English')
  assert.equal(MESSAGES.en['settings.locale.en'], 'English')
  assert.equal(MESSAGES.zh['settings.locale.zh'], MESSAGES.en['settings.locale.zh'])
})

test('ui-settings.locale: only zh/en persist, invalid values are dropped, other settings survive, default zh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-i18n-settings-'))
  try {
    assert.equal(readUiSettings(dir).locale, undefined)
    assert.equal(resolveUiLocale({ root: dir }), 'zh')
    const next = writeUiSettings(dir, { locale: 'en' })
    assert.equal(next.locale, 'en')
    assert.equal(readUiSettings(dir).locale, 'en')
    assert.equal(resolveUiLocale({ root: dir, acceptLanguage: 'zh-CN' }), 'en')
    const bad = writeUiSettings(dir, { locale: 'fr' })
    assert.equal(bad.locale, undefined, 'an unsupported locale is not persisted')
    // Writing locale keeps an existing setting intact.
    writeUiSettings(dir, { quietOrganize: { enabled: false } })
    writeUiSettings(dir, { locale: 'en' })
    const read = readUiSettings(dir)
    assert.equal(read.locale, 'en')
    assert.equal(read.quietOrganize.enabled, false)
    assert.equal(publicSettings(dir, { env: {} }).locale, 'en')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('3210 is Chinese-only for now: no English switch is shown, ui-settings.locale stays an internal capability', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-i18n-page-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  t.after(async () => {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  })
  const post = async (path, body) => {
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'x-life-ui-token': UI_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: res.status, json: await res.json() }
  }
  // zh default.
  const zhPage = await (await fetch(`${base}/`)).text()
  assert.match(zhPage, /<html lang="zh-CN">/)
  assert.match(zhPage, />概览</)
  // Audit v1.0 UX P1-5 (lead decision): the English switch is hidden; FR-50 is
  // now PARTIAL (dictionary skeleton kept, full translation deferred).
  assert.equal(zhPage.includes('id="uiLocale"'), false, 'the 3210 English switch must not be rendered')
  assert.equal(zhPage.includes('id="card-locale"'), false, 'the locale card must not be rendered')
  // The internal capability still persists zh/en through the existing endpoint.
  const switched = await post('/api/settings/locale', { locale: 'en' })
  assert.equal(switched.status, 200, JSON.stringify(switched.json))
  assert.equal(switched.json.locale, 'en')
  assert.equal(readUiSettings(dir).locale, 'en')
  // Even with en stored, the page stays Chinese (no user-visible English UI).
  const stillZh = await (await fetch(`${base}/`)).text()
  assert.match(stillZh, /<html lang="zh-CN">/)
  assert.match(stillZh, />概览</)
  assert.equal(stillZh.includes('<html lang="en">'), false)
  // The en dictionary stays a complete skeleton for the later full translation.
  assert.equal(MESSAGES.en['tab.overview'], 'Overview')
  assert.equal(MESSAGES.en['settings.locale.en'], 'English')
  // Invalid locale is refused (400), nothing changes.
  const bad = await post('/api/settings/locale', { locale: 'fr' })
  assert.equal(bad.status, 400)
  assert.equal(readUiSettings(dir).locale, 'en')
})

test('every translate key literal used by ui.mjs exists in both dictionaries', () => {
  const source = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  const keys = new Set()
  for (const match of source.matchAll(/\btr\('([^']+)'/g)) keys.add(match[1])
  for (const match of source.matchAll(/translate\((?:locale|'zh'|'en'),\s*'([^']+)'/g)) keys.add(match[1])
  assert.ok(keys.size >= 10, `expected translated shell keys, found ${keys.size}`)
  for (const key of keys) {
    assert.ok(Object.hasOwn(MESSAGES.zh, key), `ui.mjs uses key missing from zh: ${key}`)
    assert.ok(Object.hasOwn(MESSAGES.en, key), `ui.mjs uses key missing from en: ${key}`)
  }
})
