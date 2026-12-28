/**
 * FR-60 §3.2: second-layer habit switch (leaf module).
 *
 * `habits.enabled` in ui-settings.json wins, then LIFE_HABIT_ENABLED, then
 * the default `true` (Q3: record-only habit engine is on by default). This
 * module only imports node:fs/node:path so process-runner/observability can
 * read it without creating a cycle. The file is re-read on every call (no
 * cache) — the existing reload path applies a switch change without restart.
 * A corrupt settings file falls back to env/default and is flagged `corrupt`
 * instead of throwing.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

function envHabitEnabled(env) {
  const raw = env?.LIFE_HABIT_ENABLED
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = String(raw).trim().toLowerCase()
  if (['0', 'false', 'off', 'no'].includes(value)) return false
  if (['1', 'true', 'on', 'yes'].includes(value)) return true
  return undefined
}

export function readHabitSwitch({ root = null, env = process.env } = {}) {
  let corrupt = false
  let fileEnabled
  let noticeSeenAt = null
  if (root) {
    const path = join(root, 'ui-settings.json')
    if (existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          corrupt = true
        } else if (parsed.habits && typeof parsed.habits === 'object' && !Array.isArray(parsed.habits)) {
          if (typeof parsed.habits.enabled === 'boolean') fileEnabled = parsed.habits.enabled
          const seen = Number(parsed.habits.noticeSeenAt)
          if (Number.isFinite(seen) && seen > 0) noticeSeenAt = seen
        }
      } catch { corrupt = true }
    }
  }
  const fromEnv = envHabitEnabled(env)
  if (!corrupt && fileEnabled !== undefined) {
    return { enabled: fileEnabled, source: 'ui-settings', noticeSeenAt, corrupt }
  }
  if (fromEnv !== undefined) {
    return { enabled: fromEnv, source: 'env', noticeSeenAt, corrupt }
  }
  return { enabled: true, source: 'default', noticeSeenAt, corrupt }
}

export default readHabitSwitch
