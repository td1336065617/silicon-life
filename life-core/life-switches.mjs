/**
 * life-switches.mjs — v2.1.0 (FR-61/62/64; §4.4/§6.1): the single validator
 * for the three new `ui-settings.json` sections: `workspace`, `hints`,
 * `processModel`.
 *
 * Same shape as habit-switch.mjs: leaf module (node:fs/node:path only), the
 * settings file is re-read on every call (no cache), invalid values are
 * dropped instead of written through, a corrupt file falls back to env/default
 * and reports `corrupt:true` (never throws).
 *
 * Switch sources: ui-settings file > env (`LIFE_WORKSPACE_ENABLED`,
 * `LIFE_HABIT_HINT_ENABLED`, `LIFE_PROCESS_MODEL_ENABLED`) > default `false`.
 * Effective values:
 *   workspace  = workspace.enabled
 *   hints      = hints.enabled ∧ workspace.enabled
 *   processModel = processModel.enabled ∧ resolveBackgroundModel()≠off ∧
 *                  noticeSeenAt > 0 ∧ noticeFingerprint is 16 hex
 *                    (FR-63 consumer is v2.1.1; the gate shape is shared now)
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { MODEL_CALL_PROCESS_NAMES } from './process-registry.mjs'

export const LIFE_SETTINGS_FILE = 'ui-settings.json'
export const HINT_NOTICE_VERSION = 'hints-v1'
export const PROCESS_MODEL_NOTICE_VERSION = 'process_model-v2'

function isPlain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function envBool(value) {
  if (value === undefined || value === null || value === '') return undefined
  const text = String(value).trim().toLowerCase()
  if (['0', 'false', 'off', 'no'].includes(text)) return false
  if (['1', 'true', 'on', 'yes'].includes(text)) return true
  return undefined
}

function positiveTimestamp(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function validFingerprint(value) {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value) ? value : null
}

function readSettingsFile(root) {
  if (typeof root !== 'string' || root.length === 0) return { exists: false, corrupt: false, data: {} }
  const path = join(root, LIFE_SETTINGS_FILE)
  if (!existsSync(path)) return { exists: false, corrupt: false, data: {} }
  let parsed
  try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { return { exists: true, corrupt: true, data: {} } }
  if (!isPlain(parsed)) return { exists: true, corrupt: true, data: {} }
  return { exists: true, corrupt: false, data: parsed }
}

/** Whitelist one `workspace` section: `{enabled?:boolean}` only. */
export function normalizeWorkspaceSettings(section) {
  const input = isPlain(section) ? section : {}
  const out = {}
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled
  return out
}

/** Whitelist one `hints` section: `{enabled?:boolean, noticeSeenAt?:positive}`. */
export function normalizeHintsSettings(section) {
  const input = isPlain(section) ? section : {}
  const out = {}
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled
  const seen = positiveTimestamp(input.noticeSeenAt)
  if (seen !== null) out.noticeSeenAt = seen
  return out
}

/**
 * Whitelist one `processModel` section: `{enabled?, noticeSeenAt?,
 * noticeFingerprint?, perProcess?}`. v2.2 §4.6: `perProcess` only accepts the
 * registry `modelCall:true` ids; non-boolean values are dropped and unknown
 * keys ignored.
 */
export function normalizeProcessModelSettings(section) {
  const input = isPlain(section) ? section : {}
  const out = {}
  if (typeof input.enabled === 'boolean') out.enabled = input.enabled
  const seen = positiveTimestamp(input.noticeSeenAt)
  if (seen !== null) out.noticeSeenAt = seen
  const fp = validFingerprint(input.noticeFingerprint)
  if (fp !== null) out.noticeFingerprint = fp
  if (isPlain(input.perProcess)) {
    const per = {}
    for (const name of MODEL_CALL_PROCESS_NAMES) {
      if (typeof input.perProcess[name] === 'boolean') per[name] = input.perProcess[name]
    }
    // Always keep the two whitelisted keys once the section is present so the
    // default (off) is explicit in GET /api/settings.
    out.perProcess = Object.fromEntries(MODEL_CALL_PROCESS_NAMES.map((name) => [name, per[name] === true]))
  }
  return out
}

function resolveSection({ root, env, key, envName, normalize, settings = null }) {
  const file = settings !== null ? { exists: true, corrupt: false, data: settings } : readSettingsFile(root)
  const section = normalize(file.data?.[key])
  const fromEnv = envBool(env?.[envName])
  let enabled
  let source
  if (!file.corrupt && typeof section.enabled === 'boolean') {
    enabled = section.enabled
    source = 'ui-settings'
  } else if (fromEnv !== undefined) {
    enabled = fromEnv
    source = 'env'
  } else {
    enabled = false
    source = 'default'
  }
  return { enabled, source, corrupt: file.corrupt === true, section }
}

/** workspace.enabled (file > env > false). */
export function resolveWorkspaceEnabled({ root = null, env = process.env, settings = null } = {}) {
  const resolved = resolveSection({
    root, env, key: 'workspace', envName: 'LIFE_WORKSPACE_ENABLED', normalize: normalizeWorkspaceSettings, settings,
  })
  return { enabled: resolved.enabled, source: resolved.source, corrupt: resolved.corrupt }
}

/**
 * hints effective = hints.enabled ∧ workspace.enabled. `stored` is the hints
 * layer alone (what the checkbox writes); `enabled` is the effective gate.
 */
export function resolveHintsEnabled({ root = null, env = process.env, settings = null } = {}) {
  const hints = resolveSection({
    root, env, key: 'hints', envName: 'LIFE_HABIT_HINT_ENABLED', normalize: normalizeHintsSettings, settings,
  })
  const workspace = resolveWorkspaceEnabled({ root, env, settings })
  const stored = hints.enabled
  const enabled = stored === true && workspace.enabled === true
  const noticeSeenAt = hints.section.noticeSeenAt ?? null
  return {
    enabled,
    stored,
    noticeSeenAt,
    noticeSeen: noticeSeenAt !== null,
    source: hints.source,
    corrupt: hints.corrupt,
    workspaceEnabled: workspace.enabled,
  }
}

/**
 * sha256(provider|model|noticeVersion)[:16] — v2.2 §4.6: the disclosure
 * version is part of the fingerprint, so a v1 acknowledgement no longer
 * matches the v2 notice (nor does a provider/model change).
 */
export function processModelFingerprint(provider, model, noticeVersion = PROCESS_MODEL_NOTICE_VERSION) {
  return createHash('sha256').update(`${String(provider ?? '')}|${String(model ?? '')}|${String(noticeVersion ?? '')}`).digest('hex').slice(0, 16)
}

/**
 * processModel gate (FR-63 consumer is v2.1.1): enabled → background model
 * resolved and not off → notice seen with a valid 16-hex fingerprint that
 * matches the current `(provider, model)` target.
 *
 * `model` is the resolved FR-56 selection (`resolveBackgroundModel()`); when
 * it is passed the gate can verify the disclosure fingerprint:
 *   - mode `off` / invalid / `follow-main` without a resolved main chain →
 *     `skipped_model_config` (fail closed, never guessed);
 *   - no recorded notice, or the recorded fingerprint differs from
 *     `sha256(provider|model|'process_model')[:16]` → `skipped_notice`
 *     (changing provider/model re-arms the one-time disclosure).
 * Without a `model` argument (e.g. the settings view) only the notice's
 * presence is reported; `noticeSeen` never claims a target match.
 */
export function resolveProcessModelGate({ root = null, env = process.env, settings = null, model = null } = {}) {
  const resolved = resolveSection({
    root, env, key: 'processModel', envName: 'LIFE_PROCESS_MODEL_ENABLED', normalize: normalizeProcessModelSettings, settings,
  })
  const section = resolved.section
  const noticeSeenAt = section.noticeSeenAt ?? null
  const noticeFingerprint = section.noticeFingerprint ?? null
  const noticeRecorded = noticeSeenAt !== null && noticeFingerprint !== null
  let provider = null
  let modelId = null
  if (model && model.invalid !== true) {
    if (model.mode === 'dsh' && typeof model.provider === 'string' && typeof model.model === 'string') {
      provider = model.provider
      modelId = model.model
    } else if (model.mode === 'follow-main' && model.resolved
      && typeof model.resolved.provider === 'string' && typeof model.resolved.model === 'string') {
      provider = model.resolved.provider
      modelId = model.resolved.model
    }
  }
  const expectedFingerprint = provider !== null && modelId !== null ? processModelFingerprint(provider, modelId) : null
  const perProcess = Object.fromEntries(
    MODEL_CALL_PROCESS_NAMES.map((name) => [name, section.perProcess?.[name] === true]),
  )
  // `noticeSeen` only claims "seen for the CURRENT target": with a known
  // expected fingerprint a recorded notice for another provider/model is not
  // seen (changing provider/model re-arms the disclosure). With no resolved
  // target (settings view before a model is configured) presence is reported.
  const noticeSeen = noticeRecorded && (expectedFingerprint === null || noticeFingerprint === expectedFingerprint)
  let skipped = null
  if (!resolved.enabled) skipped = 'skipped_disabled'
  else if (model && (model.mode === 'off' || model.invalid === true)) skipped = 'skipped_model_config'
  else if (model && expectedFingerprint === null) skipped = 'skipped_model_config'
  else if (!noticeRecorded) skipped = 'skipped_notice'
  else if (expectedFingerprint !== null && noticeFingerprint !== expectedFingerprint) skipped = 'skipped_notice'
  return {
    enabled: resolved.enabled,
    noticeSeen,
    noticeSeenAt,
    noticeFingerprint,
    noticeRecorded,
    provider,
    model: modelId,
    expectedFingerprint,
    perProcess,
    source: resolved.source,
    corrupt: resolved.corrupt,
    skipped,
  }
}

export default {
  normalizeWorkspaceSettings,
  normalizeHintsSettings,
  normalizeProcessModelSettings,
  resolveWorkspaceEnabled,
  resolveHintsEnabled,
  resolveProcessModelGate,
}
