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
const FULLWIDTH_PUNCT = /[\u3000-\u303f\uff00-\uffef]/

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
    // Audit v1.0.1 P2-2: English copy uses ASCII punctuation, never full-width.
    assert.equal(FULLWIDTH_PUNCT.test(value), false, `en key ${key} leaks full-width punctuation: ${value}`)
  }
  // Sanity: the scanner does reject Chinese in an interface value unless whitelisted.
  assert.equal(hasCjk('保存'), true)
  assert.equal(hasCjk(stripProperNames('中文')), false)
})

test('server dictionary key hygiene: every ui.* key has a reference point in ui.mjs (no dead keys)', () => {
  const source = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  const referenced = new Set()
  for (const match of source.matchAll(/\btr\(['"]([^'"]+)['"]/g)) referenced.add(match[1])
  for (const match of source.matchAll(/\bT\(['"]([^'"]+)['"]/g)) referenced.add(match[1])
  for (const match of source.matchAll(/translate\([^,]+,\s*['"]([^'"]+)['"]/g)) referenced.add(match[1])
  // Keys held in constants / object literals (e.g. ui.816/817/830) are real
  // reference points too; comments carry no quoted ui.* key literals.
  for (const match of source.matchAll(/['"](ui\.\d+)['"]/g)) referenced.add(match[1])
  const shared = new Set(SHARED_KEYS)
  const dynamicPrefix = (key) => key.startsWith('context.state.') || key.startsWith('context.timeBand.')
  const dead = Object.keys(MESSAGES.zh).filter((key) => (
    !referenced.has(key) && !shared.has(key) && !dynamicPrefix(key)
  ))
  assert.deepEqual(dead, [], 'dictionary keys defined but never referenced by ui.mjs: ' + dead.join(', '))
  // The three keys found dead by the v1.0.1 audit are gone from both locales.
  for (const key of ['ui.832', 'ui.840', 'ui.898']) {
    assert.equal(Object.hasOwn(MESSAGES.zh, key), false, `${key} must be removed from zh`)
    assert.equal(Object.hasOwn(MESSAGES.en, key), false, `${key} must be removed from en`)
  }
})

test('t(): zh value, unknown-locale fallback, en fallback for a missing key, literal last resort, interpolation', () => {
  assert.equal(t('zh', 'tab.memories'), '记忆库')
  assert.equal(t('en', 'tab.memories'), 'Memories')
  assert.equal(t('zh', 'app.title'), '生命记忆')
  assert.equal(t('en', 'app.title'), 'Life Memory')
  // Unknown locale resolves to the zh default.
  assert.equal(t('fr', 'tab.memories'), '记忆库')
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

/** Remove JS/HTML comments; keep string literals verbatim (for the CJK scan). */
function withoutComments(pageText) {
  const scriptOpen = pageText.indexOf('<script>')
  const scriptClose = pageText.lastIndexOf('</script>')
  const htmlPart = (scriptOpen >= 0 && scriptClose > scriptOpen
    ? pageText.slice(0, scriptOpen) + pageText.slice(scriptClose + '</script>'.length)
    : pageText).replace(/<!--[\s\S]*?-->/g, '')
  if (scriptOpen < 0 || scriptClose <= scriptOpen) return htmlPart
  const js = pageText.slice(scriptOpen + '<script>'.length, scriptClose)
  let out = ''
  for (let i = 0; i < js.length;) {
    const c = js[i]
    if (c === '/' && js[i + 1] === '/') { while (i < js.length && js[i] !== '\n') i += 1; continue }
    if (c === '/' && js[i + 1] === '*') { const close = js.indexOf('*/', i + 2); i = close < 0 ? js.length : close + 2; continue }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      let j = i + 1
      while (j < js.length) {
        if (js[j] === '\\') { j += 2; continue }
        if (js[j] === quote) { j += 1; break }
        j += 1
      }
      out += js.slice(i, j); i = j; continue
    }
    out += c; i += 1
  }
  return htmlPart + '\n' + out
}

async function withPageServer(t) {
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
  return { dir, base, post, page: async () => (await fetch(`${base}/`)).text() }
}

test('3210 language switch is back: persists ui-settings.locale, sets <html lang>, survives refresh, invalid refused', async (t) => {
  const { dir, post, page } = await withPageServer(t)
  // zh default.
  const zhPage = await page()
  assert.match(zhPage, /<html lang="zh-CN">/)
  assert.match(zhPage, />概览</)
  assert.ok(zhPage.includes('id="uiLocale"'), 'the 3210 English switch must be rendered')
  assert.ok(zhPage.includes('id="card-locale"'), 'the locale card must be rendered')
  assert.match(zhPage, /<option value="zh" selected>/)
  // Switch to en: persisted, and a refresh renders the English page.
  const switched = await post('/api/settings/locale', { locale: 'en' })
  assert.equal(switched.status, 200, JSON.stringify(switched.json))
  assert.equal(switched.json.locale, 'en')
  assert.equal(readUiSettings(dir).locale, 'en')
  const enPage = await page()
  assert.match(enPage, /<html lang="en">/)
  assert.match(enPage, />Overview</)
  assert.match(enPage, />Memories</)
  assert.equal(enPage.includes('>概览<'), false, 'en page must not show the zh tab label')
  assert.match(enPage, /<option value="en" selected>/)
  assert.ok(enPage.includes('id="uiLocale"'))
  // Switching back restores zh (default experience unchanged).
  const back = await post('/api/settings/locale', { locale: 'zh' })
  assert.equal(back.status, 200)
  assert.equal(back.json.locale, 'zh')
  const zhAgain = await page()
  assert.match(zhAgain, /<html lang="zh-CN">/)
  assert.match(zhAgain, />概览</)
  // Invalid locale is refused (400), nothing changes.
  const bad = await post('/api/settings/locale', { locale: 'fr' })
  assert.equal(bad.status, 400)
  assert.equal(readUiSettings(dir).locale, 'zh')
})

test('locale=en: the served page and its inline script carry zero Chinese UI strings (proper names whitelisted)', async (t) => {
  const { post, page } = await withPageServer(t)
  assert.equal((await post('/api/settings/locale', { locale: 'en' })).status, 200)
  const enPage = await page()
  assert.match(enPage, /<html lang="en">/)
  const scanned = withoutComments(enPage)
  let stripped = scanned
  for (const name of PROPER_NAMES) stripped = stripped.split(name).join('')
  const leaks = [...stripped.matchAll(/[\u3400-\u9fff\uf900-\ufaff]+/g)].map((m) => m[0])
  assert.deepEqual(leaks.slice(0, 20), [], `en page leaks Chinese UI strings: ${leaks.slice(0, 20).join(' | ')}`)
  // Audit v1.0.1 P2-2: the en page carries no full-width punctuation either
  // (U+3000-303F / U+FF00-FFEF); punctuation lives in the dictionaries.
  const fullwidth = [...stripped.matchAll(/[\u3000-\u303f\uff00-\uffef]/g)].map((m) => m[0])
  assert.deepEqual([...new Set(fullwidth)], [], `en page leaks full-width punctuation: ${[...new Set(fullwidth)].join(' ')}`)
  // The en dictionary shipped to the client has no Chinese either (allowlist only).
  for (const [key, value] of Object.entries(MESSAGES.en)) {
    assert.equal(hasCjk(stripProperNames(value)), false, `en key ${key} leaks Chinese`)
  }
  // ui.mjs itself (comments excluded) must not hard-code full-width punctuation:
  // punctuation lives in the dictionaries so en can use ASCII punctuation.
  const sourceLeaks = readFileSync(join(HERE, 'ui.mjs'), 'utf8').split('\n')
    .filter((line) => {
      const trimmed = line.trim()
      return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('<!--'))
    })
    .filter((line) => FULLWIDTH_PUNCT.test(line))
    .map((line) => line.trim())
  assert.deepEqual(sourceLeaks, [], 'ui.mjs hard-codes full-width punctuation: ' + sourceLeaks.join(' | '))
  // Sanity: the zh page does contain Chinese, so the scan is not vacuous.
  assert.equal((await post('/api/settings/locale', { locale: 'zh' })).status, 200)
  const zhPage = await page()
  assert.equal(hasCjk(withoutComments(zhPage)), true)
  assert.equal(FULLWIDTH_PUNCT.test(withoutComments(zhPage)), true, 'the zh page keeps its Chinese punctuation')
})

test('every translate key literal used by ui.mjs exists in both dictionaries and client keys stay embedded', () => {
  const source = readFileSync(join(HERE, 'ui.mjs'), 'utf8')
  const keys = new Set()
  for (const match of source.matchAll(/\btr\(['"]([^'"]+)['"]/g)) keys.add(match[1])
  for (const match of source.matchAll(/\bT\(['"]([^'"]+)['"]/g)) keys.add(match[1])
  for (const match of source.matchAll(/translate\((?:locale|'zh'|'en'),\s*['"]([^'"]+)['"]/g)) keys.add(match[1])
  assert.ok(keys.size >= 850, `expected the full 3210 dictionary in use, found ${keys.size}`)
  for (const key of keys) {
    assert.ok(Object.hasOwn(MESSAGES.zh, key), `ui.mjs uses key missing from zh: ${key}`)
    assert.ok(Object.hasOwn(MESSAGES.en, key), `ui.mjs uses key missing from en: ${key}`)
  }
  // Client-side T() keys must be exactly the subset embedded into the page.
  const clientKeys = new Set()
  for (const match of source.matchAll(/\bT\(['"]([^'"]+)['"]/g)) clientKeys.add(match[1])
  const listMatch = /const CLIENT_I18N_KEYS = Object\.freeze\(\[([^\]]*)\]\)/.exec(source)
  assert.ok(listMatch, 'CLIENT_I18N_KEYS must be declared')
  const embedded = new Set([...listMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]))
  assert.deepEqual([...clientKeys].sort(), [...embedded].sort(), 'embedded client dictionary must match every T() key')
  for (const key of embedded) {
    assert.ok(Object.hasOwn(MESSAGES.zh, key), `embedded key missing from zh: ${key}`)
    assert.ok(Object.hasOwn(MESSAGES.en, key), `embedded key missing from en: ${key}`)
  }
})

test('v2.36 ui.1045 says the cooldown is per chat (same conversation)', () => {
  assert.ok(MESSAGES.zh['ui.1045'].includes('同一条对话'), 'zh copy mentions the same chat')
  assert.ok(MESSAGES.zh['ui.1045'].includes('换一条对话'), 'zh copy says a new chat starts fresh')
  assert.ok(MESSAGES.en['ui.1045'].includes('same chat'), 'en copy mentions the same chat')
  assert.ok(MESSAGES.en['ui.1045'].includes('new chat starts fresh'), 'en copy says a new chat starts fresh')
})
