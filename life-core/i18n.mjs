/**
 * v1.0 batch 5 (FR-50; NFR-24) — the single source of truth for the 3210 UI
 * dictionary. The DSH panel keeps its own embedded namespace `life` dictionary
 * (client.js) and shares the same key names / semantics; `SHARED_KEYS` is the
 * contract both dictionaries must carry (`i18n.test.mjs` aligns them).
 *
 * Rules:
 *  - `zh` is the default, `en` is the fallback for an unknown locale.
 *  - `t(locale, key, params)` never throws: unknown locale -> zh, missing key
 *    -> en, missing everywhere -> the key itself.
 *  - Only interface strings live here. User content (memory text, documents)
 *    is never a translation unit and is never scanned for Chinese.
 *  - No third language: adding one is a new version, not a dictionary entry.
 */

export const LOCALES = Object.freeze(['zh', 'en'])
export const DEFAULT_LOCALE = 'zh'
export const FALLBACK_LOCALE = 'en'

/** Keys that the DSH client dictionary must also provide (same names). */
export const SHARED_KEYS = Object.freeze([
  'app.title', 'app.subtitle', 'app.tagline', 'app.navLabel',
  'tab.overview', 'tab.memories', 'tab.timeline', 'tab.candidates',
  'tab.governance', 'tab.more', 'tab.backup', 'tab.docs', 'tab.graph', 'tab.settings', 'tab.maintenance',
  'common.refresh', 'common.save', 'common.cancel', 'common.delete', 'common.close',
  'common.confirm', 'common.back', 'common.search', 'common.clear',
  'status.connected', 'status.connecting', 'status.notConnected',
  'settings.locale.title', 'settings.locale.label', 'settings.locale.zh', 'settings.locale.en',
  'settings.locale.hint',
  'export.title', 'export.button', 'export.done', 'export.failed',
  'import.preview.title', 'import.preview.button', 'import.preview.confirm',
  'import.preview.cancel', 'import.preview.summary', 'import.preview.noPrivate',
  'import.preview.deleted', 'import.preview.conflicts', 'import.preview.guards',
  'import.preview.stale', 'import.preview.done',
  'a11y.tablistLabel', 'a11y.closeDialog',
])

export const MESSAGES = Object.freeze({
  zh: Object.freeze({
    'app.title': '生命记忆',
    'app.subtitle': '管理台',
    'app.tagline': '本地记忆库 · 仅本机回环 127.0.0.1:3210',
    'app.navLabel': '页面分栏',
    'tab.overview': '概览',
    'tab.memories': '记忆',
    'tab.timeline': '时间线',
    'tab.candidates': '候选审核',
    'tab.governance': '治理',
    'tab.maintenance': '维护',
    'tab.settings': '设置',
    'tab.docs': '资料',
    'tab.graph': '关联',
    'tab.more': '更多',
    'tab.backup': '备份与恢复',
    'common.refresh': '刷新',
    'common.save': '保存',
    'common.cancel': '取消',
    'common.delete': '删除',
    'common.close': '关闭',
    'common.confirm': '确认',
    'common.back': '返回',
    'common.search': '搜索',
    'common.clear': '清除',
    'status.connected': '已配对 · 已连接本地服务',
    'status.connecting': '已配对 · 等待连接',
    'status.notConnected': '未配对（请先配对本地服务）',
    'settings.locale.title': '界面语言',
    'settings.locale.label': '显示语言',
    'settings.locale.zh': '中文',
    'settings.locale.en': 'English',
    'settings.locale.hint': '切换后本页立即更新；只保存在本机，不上传。',
    'export.title': '导出',
    'export.button': '导出加密备份包',
    'export.done': '已导出加密包',
    'export.failed': '导出失败',
    'import.preview.title': '导入预览',
    'import.preview.button': '先预览（只读，不写入）',
    'import.preview.confirm': '确认导入',
    'import.preview.cancel': '取消预览',
    'import.preview.summary': '预览摘要',
    'import.preview.noPrivate': '隐私条目未授权，不会进入导出包',
    'import.preview.deleted': '已删除 {n} 条，不会恢复',
    'import.preview.conflicts': '有 {n} 条冲突需要先处理',
    'import.preview.guards': '包含 {n} 条不再提起标记',
    'import.preview.stale': '预览已过期：数据有变化，请重新预览后再确认',
    'import.preview.done': '导入完成',
    'a11y.tablistLabel': '页面分栏',
    'a11y.closeDialog': '关闭对话框',
  }),
  en: Object.freeze({
    'app.title': 'Life Memory',
    'app.subtitle': 'Console',
    'app.tagline': 'Local memory store · loopback only 127.0.0.1:3210',
    'app.navLabel': 'Page sections',
    'tab.overview': 'Overview',
    'tab.memories': 'Memories',
    'tab.timeline': 'Timeline',
    'tab.candidates': 'Candidates',
    'tab.governance': 'Governance',
    'tab.maintenance': 'Maintenance',
    'tab.settings': 'Settings',
    'tab.docs': 'Documents',
    'tab.graph': 'Relations',
    'tab.more': 'More',
    'tab.backup': 'Backup & Restore',
    'common.refresh': 'Refresh',
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.delete': 'Delete',
    'common.close': 'Close',
    'common.confirm': 'Confirm',
    'common.back': 'Back',
    'common.search': 'Search',
    'common.clear': 'Clear',
    'status.connected': 'Paired · connected to the local service',
    'status.connecting': 'Paired · waiting for connection',
    'status.notConnected': 'Not paired (pair with the local service first)',
    'settings.locale.title': 'Interface language',
    'settings.locale.label': 'Display language',
    'settings.locale.zh': '中文',
    'settings.locale.en': 'English',
    'settings.locale.hint': 'Applies to this page immediately; stored locally only, never uploaded.',
    'export.title': 'Export',
    'export.button': 'Export encrypted package',
    'export.done': 'Encrypted package exported',
    'export.failed': 'Export failed',
    'import.preview.title': 'Import preview',
    'import.preview.button': 'Preview first (read-only)',
    'import.preview.confirm': 'Confirm import',
    'import.preview.cancel': 'Cancel preview',
    'import.preview.summary': 'Preview summary',
    'import.preview.noPrivate': 'Private items are not authorized and stay out of the package',
    'import.preview.deleted': '{n} deleted item(s) will not be restored',
    'import.preview.conflicts': '{n} conflict(s) must be resolved first',
    'import.preview.guards': '{n} never-mention guard(s) included',
    'import.preview.stale': 'This preview is stale: data changed, preview again before confirming',
    'import.preview.done': 'Import complete',
    'a11y.tablistLabel': 'Page sections',
    'a11y.closeDialog': 'Close dialog',
  }),
})

/**
 * Proper names that stay untranslated and are whitelisted by the locale scan.
 * (Codes, hosts, product names and protocol tokens.)
 */
export const PROPER_NAMES = Object.freeze([
  'DSH', 'DeepSeek', 'Life Memory', 'SQLite', 'JSON', 'C-08', 'FR-49', 'FR-50', 'FR-51',
  'NFR-24', 'C-25', '127.0.0.1', 'localhost', '3210', 'epoch', 'sessionRef', 'authorizationRef',
  'previewId', '.life', 'UI', 'token', 'guard', 'private', 'never_mention', '中文',
  // Brand mark (logo glyph), not prose.
  '生',
])

/** Resolve a locale: explicit value wins; browser hint only suggests. */
export function resolveLocale(value, { acceptLanguage = null } = {}) {
  const explicit = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (LOCALES.includes(explicit)) return explicit
  if (typeof acceptLanguage === 'string' && acceptLanguage.length > 0) {
    const first = acceptLanguage.split(',')[0]?.trim().toLowerCase() ?? ''
    if (first.startsWith('en')) return 'en'
    if (first.startsWith('zh')) return 'zh'
  }
  return DEFAULT_LOCALE
}

/**
 * Translate one key. Unknown locale falls back to zh; a key missing in the
 * requested locale falls back to en; a key missing everywhere returns the key.
 */
export function t(locale, key, params = {}, messages = MESSAGES) {
  const resolved = LOCALES.includes(locale) ? locale : DEFAULT_LOCALE
  const table = messages?.[resolved] ?? {}
  const fallback = messages?.[FALLBACK_LOCALE] ?? {}
  const raw = Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : (Object.prototype.hasOwnProperty.call(fallback, key) ? fallback[key] : key)
  if (typeof raw !== 'string') return String(key)
  if (!params || typeof params !== 'object') return raw
  return raw.replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  ))
}

/** Keys present in the default dictionary but missing from `locale`. */
export function missingKeys(locale, messages = MESSAGES) {
  const base = messages?.[DEFAULT_LOCALE] ?? {}
  const target = messages?.[locale] ?? {}
  return Object.keys(base).filter((key) => !Object.prototype.hasOwnProperty.call(target, key))
}

/** Keys present in `locale` but absent from the default dictionary (extra keys). */
export function extraKeys(locale, messages = MESSAGES) {
  const base = messages?.[DEFAULT_LOCALE] ?? {}
  const target = messages?.[locale] ?? {}
  return Object.keys(target).filter((key) => !Object.prototype.hasOwnProperty.call(base, key))
}

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** True when a translated string contains a CJK character (scan helper). */
export function hasCjk(value) {
  return CJK.test(String(value ?? ''))
}
