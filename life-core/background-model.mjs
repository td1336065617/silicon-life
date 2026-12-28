/**
 * FR-56 (v2.0.0 §4): lightweight background-process model selection.
 *
 * Three values only: `follow-main` (default), `dsh` (an existing DSH route
 * `provider/model`) and `off`. The selection lives in
 * `ui-settings.json.backgroundModel` ({mode, provider?, model?, noticeSeenAt?});
 * the env `LIFE_BACKGROUND_MODEL` is the fallback (`follow-main` / `off` /
 * `<provider>/<model>`), and the code default is `follow-main`.
 *
 * Precedence: ui-settings > env > default. The file is re-read on every call
 * (no cache) so the existing reload path applies a change without a restart.
 * An invalid selection (unknown mode, or `dsh` missing provider/model) resolves
 * to `{ok:false, code:'BACKGROUND_MODEL_INVALID'}` and fails closed as `off` —
 * it never guesses and never falls back to `follow-main`.
 *
 * Leaf module: imports only node:fs/node:path so observability/ui can use it
 * without a cycle. No provider registry, no discovery, no StorePort. `dsh` is
 * only validated for shape here; whether the route is usable is left to the
 * real call (FR-63), which fails closed with BACKGROUND_MODEL_UNAVAILABLE.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const BACKGROUND_MODEL_MODES = Object.freeze(['follow-main', 'dsh', 'off'])
export const DEFAULT_BACKGROUND_MODEL = 'follow-main'
export const BACKGROUND_MODEL_INVALID = 'BACKGROUND_MODEL_INVALID'
export const BACKGROUND_MODEL_ENV = 'LIFE_BACKGROUND_MODEL'
export const BACKGROUND_MODEL_SETTINGS_FILE = 'ui-settings.json'
// The plugin config main-chain defaults (capture.js DshModelAdapter). This is
// NOT "the currently selected session model": no session is inspected and no
// DSH internal file is read.
export const DEFAULT_MAIN_PROVIDER = 'qianwen'
export const DEFAULT_MAIN_MODEL = 'deepseek-v4.1-flash-1214'
export const BACKGROUND_PROVIDER_MAX_LENGTH = 64
export const BACKGROUND_MODEL_MAX_LENGTH = 128
// Real source of the plugin config main chain for `follow-main`:
// LIFE_PLUGIN_PROVIDER / LIFE_PLUGIN_MODEL env, or `<root>/plugin-main.json`
// written by the capture plugin from its effective config. Neither is
// required: without them the chain stays UNRESOLVED (`resolved: null`).
export const PLUGIN_MAIN_PROVIDER_ENV = 'LIFE_PLUGIN_PROVIDER'
export const PLUGIN_MAIN_MODEL_ENV = 'LIFE_PLUGIN_MODEL'
export const PLUGIN_MAIN_FILE = 'plugin-main.json'

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Normalize one `backgroundModel` section without dropping invalid values. */
export function normalizeBackgroundModelConfig(raw) {
  const out = {}
  if (!isPlain(raw)) return out
  // Keep a present `mode` verbatim (even non-string / null / number / bool /
  // object / array) so validation can fail closed as BACKGROUND_MODEL_INVALID.
  // Dropping it here is what used to make `{mode:123}` silently fall back to
  // the follow-main default. Only a missing/undefined mode means "not set".
  if (raw.mode !== undefined) out.mode = typeof raw.mode === 'string' ? raw.mode.trim() : raw.mode
  if (typeof raw.provider === 'string') out.provider = raw.provider
  if (typeof raw.model === 'string') out.model = raw.model
  const seen = Number(raw.noticeSeenAt)
  if (Number.isFinite(seen) && seen > 0) out.noticeSeenAt = seen
  return out
}

/**
 * Validate one selection. Returns `{ok:true, mode, provider, model}` or
 * `{ok:false, code:'BACKGROUND_MODEL_INVALID'}`.
 */
export function validateBackgroundModelSelection({ mode, provider, model } = {}) {
  const m = cleanString(mode)
  if (!BACKGROUND_MODEL_MODES.includes(m)) return { ok: false, code: BACKGROUND_MODEL_INVALID }
  if (m !== 'dsh') return { ok: true, mode: m, provider: null, model: null }
  const p = cleanString(provider)
  const mm = cleanString(model)
  if (!p || !mm) return { ok: false, code: BACKGROUND_MODEL_INVALID }
  if (p.length > BACKGROUND_PROVIDER_MAX_LENGTH || p.includes('/')) {
    return { ok: false, code: BACKGROUND_MODEL_INVALID }
  }
  if (mm.length > BACKGROUND_MODEL_MAX_LENGTH) return { ok: false, code: BACKGROUND_MODEL_INVALID }
  return { ok: true, mode: m, provider: p, model: mm }
}

/** Parse the env fallback: `follow-main` / `off` / `<provider>/<model>`. */
export function parseBackgroundModelEnv(raw) {
  const value = String(raw ?? '').trim()
  if (value === 'follow-main') return { ok: true, mode: 'follow-main', provider: null, model: null }
  if (value === 'off') return { ok: true, mode: 'off', provider: null, model: null }
  // `dsh` alone is not a route; a route is `<provider>/<model>`.
  const slash = value.indexOf('/')
  if (slash <= 0) return { ok: false, code: BACKGROUND_MODEL_INVALID }
  return validateBackgroundModelSelection({
    mode: 'dsh',
    provider: value.slice(0, slash),
    model: value.slice(slash + 1),
  })
}

function readSettingsSection(root) {
  if (!root) return { section: null, corrupt: false }
  const path = join(root, BACKGROUND_MODEL_SETTINGS_FILE)
  if (!existsSync(path)) return { section: null, corrupt: false }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!isPlain(parsed)) return { section: null, corrupt: true }
    return { section: normalizeBackgroundModelConfig(parsed.backgroundModel), corrupt: false }
  } catch {
    return { section: null, corrupt: true }
  }
}

/**
 * Resolve the plugin config main chain WITHOUT guessing.
 *
 * `resolved: true` (and `provider`/`model` both non-empty strings) only when a
 * real injected config pair is known, or the env pair, or `<root>/plugin-main.json`
 * (written by capture from its effective config). Partial or absent values
 * stay unresolved (`provider`/`model` null, `resolved: false`); the hard-coded
 * plugin defaults are never reported as resolved truth.
 */
function mainChain(config, { root = null, env = null } = {}) {
  let provider = cleanString(config?.provider)
  let model = cleanString(config?.model)
  let source = provider || model ? 'config' : 'none'
  if (!provider && !model && env) {
    const envProvider = cleanString(env[PLUGIN_MAIN_PROVIDER_ENV])
    const envModel = cleanString(env[PLUGIN_MAIN_MODEL_ENV])
    if (envProvider || envModel) {
      provider = envProvider
      model = envModel
      source = 'env'
    }
  }
  if (!provider && !model && root) {
    try {
      const path = join(root, PLUGIN_MAIN_FILE)
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, 'utf8'))
        const fileProvider = cleanString(parsed?.provider)
        const fileModel = cleanString(parsed?.model)
        if (fileProvider || fileModel) {
          provider = fileProvider
          model = fileModel
          source = 'file'
        }
      }
    } catch { /* unreadable bridge file: stay unresolved */ }
  }
  const resolved = Boolean(provider && model)
  return { provider: provider || null, model: model || null, resolved, source }
}

function configuredFrom(section) {
  const out = {}
  if (typeof section?.mode === 'string') out.mode = section.mode
  if (typeof section?.provider === 'string' && section.provider !== '') out.provider = section.provider
  if (typeof section?.model === 'string' && section.model !== '') out.model = section.model
  return out
}

function okResult({ checked, source, noticeSeenAt, main, configured, corrupt }) {
  return {
    ok: true,
    code: null,
    invalid: false,
    mode: checked.mode,
    configuredMode: checked.mode,
    provider: checked.mode === 'dsh' ? checked.provider : null,
    model: checked.mode === 'dsh' ? checked.model : null,
    current: checked.mode === 'dsh' ? `${checked.provider}/${checked.model}` : checked.mode,
    // resolved semantics: non-null ONLY when follow-main and the plugin config
    // main chain is really known (both provider and model). Unknown -> null.
    resolved: checked.mode === 'follow-main' && main.resolved
      ? { provider: main.provider, model: main.model }
      : null,
    main,
    source,
    noticeSeenAt,
    configured,
    corrupt,
  }
}

function invalidResult({ source, noticeSeenAt, main, configured, corrupt }) {
  return {
    ok: false,
    code: BACKGROUND_MODEL_INVALID,
    invalid: true,
    // Fail closed: the effective value is `off` (no guessing, no follow-main).
    mode: 'off',
    configuredMode: configured.mode ?? null,
    provider: null,
    model: null,
    current: 'off',
    resolved: null,
    main,
    source,
    noticeSeenAt,
    configured,
    corrupt,
  }
}

/**
 * Resolve the background-process model selection (ui-settings > env > default).
 * Pass `settings` (the normalized ui-settings object) or `root` (the file is
 * then read fresh), `env`, and `config` (the plugin's `{provider, model}` main
 * chain, used only for `follow-main` resolution/display).
 */
export function resolveBackgroundModel({ root = null, settings = null, env = process.env, config = {} } = {}) {
  const main = mainChain(config, { root, env })
  let section = null
  let corrupt = false
  if (isPlain(settings)) {
    section = normalizeBackgroundModelConfig(settings.backgroundModel)
  } else if (root) {
    const read = readSettingsSection(root)
    section = read.section
    corrupt = read.corrupt
  }
  const noticeSeenAt = section?.noticeSeenAt ?? null

  // 1) ui-settings: any present mode (string or not) is an explicit selection;
  // a non-string/invalid value fails closed instead of falling back.
  if (section && section.mode !== undefined) {
    const configured = configuredFrom(section)
    const checked = validateBackgroundModelSelection(section)
    if (!checked.ok) return invalidResult({ source: 'ui-settings', noticeSeenAt, main, configured, corrupt })
    return okResult({ checked, source: 'ui-settings', noticeSeenAt, main, configured, corrupt })
  }

  // 2) env fallback.
  const rawEnv = env?.[BACKGROUND_MODEL_ENV]
  if (rawEnv !== undefined) {
    // Only undefined means "unset". A present non-string value (null, number,
    // bool, object, array) or a blank/invalid string fails closed as off.
    if (typeof rawEnv !== 'string') {
      const configured = { mode: rawEnv === null ? 'null' : String(rawEnv) }
      return invalidResult({ source: 'env', noticeSeenAt, main, configured, corrupt })
    }
    // blank env is treated as unset -> falls through to the default
    if (rawEnv.trim() !== '') {
      const checked = parseBackgroundModelEnv(rawEnv)
      const configured = checked.ok
        ? (checked.mode === 'dsh' ? { mode: 'dsh', provider: checked.provider, model: checked.model } : { mode: checked.mode })
        : { mode: String(rawEnv).trim() }
      if (!checked.ok) return invalidResult({ source: 'env', noticeSeenAt, main, configured, corrupt })
      return okResult({ checked, source: 'env', noticeSeenAt, main, configured, corrupt })
    }
  }

  // 3) code default.
  return okResult({
    checked: { ok: true, mode: DEFAULT_BACKGROUND_MODEL, provider: null, model: null },
    source: 'default', noticeSeenAt, main, configured: { mode: DEFAULT_BACKGROUND_MODEL }, corrupt,
  })
}

/** Public `/api/settings` view of one resolution (no secrets involved). */
export function publicBackgroundModel(resolution) {
  return {
    mode: resolution.mode,
    configuredMode: resolution.configuredMode,
    provider: resolution.provider,
    model: resolution.model,
    noticeSeenAt: resolution.noticeSeenAt ?? null,
    source: resolution.source,
    invalid: resolution.invalid === true,
    ...(resolution.invalid ? { code: resolution.code } : {}),
    current: resolution.current,
    resolved: resolution.resolved ?? null,
    configured: resolution.configured ?? {},
  }
}
