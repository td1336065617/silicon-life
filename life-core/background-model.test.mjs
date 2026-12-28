/**
 * FR-56 (v2.0.0 §4) — lightweight background-process model selection.
 *
 * Covers: three-value resolution (follow-main default / dsh / off), invalid
 * fail-closed (never guessed, never falls back to follow-main), precedence
 * ui-settings > env > default, per-call hot read, follow-main resolving to the
 * injected plugin config values (never a DSH session/internals), dsh shape
 * validation, env parsing, /api/settings read+write, background_model_changed
 * audit (field values only, no secret), /api/observability.model shape, and
 * the v2.0.0 no-consumer golden (no source reads the selection; the
 * process_model phase is consumed only by the unit test itself).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import { readUiSettings, writeUiSettings, computeObservability, publicSettings } from './observability.mjs'
import {
  BACKGROUND_MODEL_INVALID,
  DEFAULT_BACKGROUND_MODEL,
  DEFAULT_MAIN_MODEL,
  DEFAULT_MAIN_PROVIDER,
  PLUGIN_MAIN_FILE,
  parseBackgroundModelEnv,
  resolveBackgroundModel,
  validateBackgroundModelSelection,
} from './background-model.mjs'
import { SURFACES } from './egress-coverage.mjs'
import { PROCESSES } from './process-registry.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const UI_TOKEN = 'ui-background-model-test-token-2026'

test('FR-56: three values parse, default is follow-main, dsh is validated, off is off', () => {
  const def = resolveBackgroundModel({ settings: {}, env: {} })
  assert.equal(def.ok, true)
  assert.equal(def.mode, DEFAULT_BACKGROUND_MODEL)
  assert.equal(def.mode, 'follow-main')
  assert.equal(def.source, 'default')
  assert.equal(def.invalid, false)
  assert.equal(def.current, 'follow-main')
  // No injected/env/file truth: follow-main stays UNRESOLVED, never invents the
  // hard-coded plugin defaults.
  assert.equal(def.resolved, null)
  assert.equal(def.main.resolved, false)
  assert.equal(def.main.provider, null)
  assert.equal(def.main.model, null)

  const off = resolveBackgroundModel({ settings: { backgroundModel: { mode: 'off' } }, env: {} })
  assert.equal(off.ok, true)
  assert.equal(off.mode, 'off')
  assert.equal(off.current, 'off')
  assert.equal(off.resolved, null)

  const dsh = resolveBackgroundModel({
    settings: { backgroundModel: { mode: 'dsh', provider: 'deepseek', model: 'deepseek-chat' } }, env: {},
  })
  assert.equal(dsh.ok, true)
  assert.equal(dsh.mode, 'dsh')
  assert.equal(dsh.current, 'deepseek/deepseek-chat')
  assert.equal(dsh.resolved, null)

  assert.deepEqual(validateBackgroundModelSelection({ mode: 'follow-main' }), { ok: true, mode: 'follow-main', provider: null, model: null })
  assert.equal(validateBackgroundModelSelection({ mode: 'off' }).ok, true)
  // provider: non-empty, <=64, no '/'; model: non-empty, <=128.
  assert.equal(validateBackgroundModelSelection({ mode: 'dsh', provider: 'qianwen', model: 'm' }).ok, true)
  assert.equal(validateBackgroundModelSelection({ mode: 'dsh', provider: '', model: 'm' }).code, BACKGROUND_MODEL_INVALID)
  assert.equal(validateBackgroundModelSelection({ mode: 'dsh', provider: 'q', model: '' }).code, BACKGROUND_MODEL_INVALID)
  assert.equal(validateBackgroundModelSelection({ mode: 'dsh', provider: 'a/b', model: 'm' }).code, BACKGROUND_MODEL_INVALID)
  assert.equal(validateBackgroundModelSelection({ mode: 'dsh', provider: 'p'.repeat(65), model: 'm' }).code, BACKGROUND_MODEL_INVALID)
  assert.equal(validateBackgroundModelSelection({ mode: 'dsh', provider: 'p'.repeat(64), model: 'm'.repeat(128) }).ok, true)
  assert.equal(validateBackgroundModelSelection({ mode: 'dsh', provider: 'p', model: 'm'.repeat(129) }).code, BACKGROUND_MODEL_INVALID)
  // model may contain a slash; provider may not (first slash separates).
  assert.deepEqual(validateBackgroundModelSelection({ mode: 'dsh', provider: 'openrouter', model: 'vendor/model' }), {
    ok: true, mode: 'dsh', provider: 'openrouter', model: 'vendor/model',
  })
})

test('FR-56: invalid configuration fails closed as off (never guessed, never falls back to follow-main)', () => {
  const cases = [
    { backgroundModel: { mode: 'bogus' } },
    { backgroundModel: { mode: 'dsh' } },
    { backgroundModel: { mode: 'dsh', provider: 'qianwen' } },
    { backgroundModel: { mode: 'dsh', model: 'm' } },
    { backgroundModel: { mode: '' } },
    { backgroundModel: { mode: 'dsh', provider: 'a/b', model: 'm' } },
  ]
  for (const settings of cases) {
    const res = resolveBackgroundModel({ settings, env: { LIFE_BACKGROUND_MODEL: 'follow-main' } })
    assert.equal(res.ok, false, JSON.stringify(settings))
    assert.equal(res.code, BACKGROUND_MODEL_INVALID)
    assert.equal(res.invalid, true)
    // fail closed: effective off, NOT follow-main and NOT the env value.
    assert.equal(res.mode, 'off')
    assert.equal(res.current, 'off')
    assert.equal(res.resolved, null)
    assert.equal(res.source, 'ui-settings')
    assert.equal(res.provider, null)
    assert.equal(res.model, null)
  }
  // Invalid env value also fails closed.
  for (const value of ['dsh', 'bogus', '/model', 'provider/']) {
    const res = resolveBackgroundModel({ settings: {}, env: { LIFE_BACKGROUND_MODEL: value } })
    assert.equal(res.ok, false, value)
    assert.equal(res.code, BACKGROUND_MODEL_INVALID)
    assert.equal(res.mode, 'off')
    assert.equal(res.source, 'env')
  }
  // Validation helper agrees with the resolver.
  assert.equal(validateBackgroundModelSelection({ mode: 'unknown' }).code, BACKGROUND_MODEL_INVALID)
})

test('FR-56: env fallback parses follow-main / off / <provider>/<model>', () => {
  const follow = resolveBackgroundModel({ settings: {}, env: { LIFE_BACKGROUND_MODEL: 'follow-main' } })
  assert.equal(follow.mode, 'follow-main')
  assert.equal(follow.source, 'env')
  const off = resolveBackgroundModel({ settings: {}, env: { LIFE_BACKGROUND_MODEL: 'off' } })
  assert.equal(off.mode, 'off')
  assert.equal(off.source, 'env')
  const route = resolveBackgroundModel({ settings: {}, env: { LIFE_BACKGROUND_MODEL: 'qianwen/deepseek-v4.1-flash-1214' } })
  assert.equal(route.mode, 'dsh')
  assert.equal(route.provider, 'qianwen')
  assert.equal(route.model, 'deepseek-v4.1-flash-1214')
  assert.equal(route.current, 'qianwen/deepseek-v4.1-flash-1214')
  assert.equal(route.source, 'env')
  assert.equal(parseBackgroundModelEnv('openrouter/vendor/model').model, 'vendor/model')
  assert.equal(parseBackgroundModelEnv('').ok, false)
  // Blank env is treated as unset -> default.
  assert.equal(resolveBackgroundModel({ settings: {}, env: { LIFE_BACKGROUND_MODEL: '   ' } }).source, 'default')
})

test('FR-56: precedence ui-settings > env > default', () => {
  const env = { LIFE_BACKGROUND_MODEL: 'env-prov/env-model' }
  assert.equal(resolveBackgroundModel({ settings: {}, env }).mode, 'dsh')
  assert.equal(resolveBackgroundModel({ settings: {}, env }).source, 'env')
  const fromFile = resolveBackgroundModel({ settings: { backgroundModel: { mode: 'off' } }, env })
  assert.equal(fromFile.mode, 'off')
  assert.equal(fromFile.source, 'ui-settings')
  const fromFile2 = resolveBackgroundModel({
    settings: { backgroundModel: { mode: 'dsh', provider: 'p', model: 'm' } }, env,
  })
  assert.equal(fromFile2.current, 'p/m')
  assert.equal(fromFile2.source, 'ui-settings')
  // A ui-settings invalid selection does NOT fall through to env.
  const invalid = resolveBackgroundModel({ settings: { backgroundModel: { mode: 'dsh', provider: 'p' } }, env })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.mode, 'off')
  assert.equal(invalid.source, 'ui-settings')
})

test('FR-56: follow-main resolves the injected plugin config value (never a session/DSH file)', () => {
  const res = resolveBackgroundModel({
    settings: { backgroundModel: { mode: 'follow-main' } }, env: {},
    config: { provider: 'plugin-p', model: 'plugin-m' },
  })
  assert.equal(res.mode, 'follow-main')
  assert.deepEqual(res.resolved, { provider: 'plugin-p', model: 'plugin-m' })
  // Partial config is not truth: resolved stays null (no hard-coded fill-in).
  const partial = resolveBackgroundModel({
    settings: {}, env: {}, config: { provider: 'plugin-only' },
  })
  assert.equal(partial.resolved, null)
  assert.equal(partial.main.resolved, false)
  assert.equal(partial.main.provider, 'plugin-only')
  assert.equal(partial.main.model, null)
  const view = publicSettings(mkdtempSync(join(tmpdir(), 'life-bm-')), {
    env: {}, config: { provider: 'plugin-p', model: 'plugin-m' },
  })
  assert.equal(view.backgroundModel.mode, 'follow-main')
  assert.equal(view.backgroundModel.resolved.provider, 'plugin-p')
  assert.equal(view.backgroundModel.resolved.model, 'plugin-m')
})

test('FR-56: follow-main unresolved placeholder vs real env/file sources (no fake default)', () => {
  const bare = resolveBackgroundModel({ settings: {}, env: {} })
  assert.equal(bare.mode, 'follow-main')
  assert.equal(bare.resolved, null)
  assert.equal(bare.main.resolved, false)
  const bareText = JSON.stringify(bare)
  assert.equal(bareText.includes(DEFAULT_MAIN_PROVIDER), false, 'must not report the hard-coded provider as resolved')
  assert.equal(bareText.includes(DEFAULT_MAIN_MODEL), false, 'must not report the hard-coded model as resolved')

  // Real env pair is truth; partial env stays unresolved.
  const fromEnv = resolveBackgroundModel({
    settings: {}, env: { LIFE_PLUGIN_PROVIDER: 'env-p', LIFE_PLUGIN_MODEL: 'env-m' },
  })
  assert.deepEqual(fromEnv.resolved, { provider: 'env-p', model: 'env-m' })
  assert.equal(fromEnv.main.source, 'env')
  assert.equal(resolveBackgroundModel({ settings: {}, env: { LIFE_PLUGIN_PROVIDER: 'env-p' } }).resolved, null)

  // <root>/plugin-main.json (written by capture from its effective config) is truth.
  const dir = mkdtempSync(join(tmpdir(), 'life-bm-main-'))
  try {
    assert.equal(resolveBackgroundModel({ root: dir, env: {} }).resolved, null)
    writeFileSync(join(dir, PLUGIN_MAIN_FILE), JSON.stringify({ v: 1, provider: 'file-p', model: 'file-m' }))
    const fromFile = resolveBackgroundModel({ root: dir, env: {} })
    assert.deepEqual(fromFile.resolved, { provider: 'file-p', model: 'file-m' })
    assert.equal(fromFile.main.source, 'file')
    // Injected config still wins over file/env.
    const injected = resolveBackgroundModel({
      root: dir, env: { LIFE_PLUGIN_PROVIDER: 'env-p', LIFE_PLUGIN_MODEL: 'env-m' },
      config: { provider: 'cfg-p', model: 'cfg-m' },
    })
    assert.deepEqual(injected.resolved, { provider: 'cfg-p', model: 'cfg-m' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('FR-56: non-string mode (null/number/bool/object/array) fails closed as off; missing/undefined stays default', () => {
  for (const mode of [null, 123, 0, true, false, {}, { nested: 1 }, [], ['follow-main'], '']) {
    const res = resolveBackgroundModel({ settings: { backgroundModel: { mode } }, env: { LIFE_BACKGROUND_MODEL: 'follow-main' } })
    assert.equal(res.ok, false, `mode=${JSON.stringify(mode)}`)
    assert.equal(res.code, BACKGROUND_MODEL_INVALID)
    assert.equal(res.invalid, true)
    assert.equal(res.mode, 'off')
    assert.equal(res.current, 'off')
    assert.equal(res.resolved, null)
    assert.equal(res.source, 'ui-settings')
    assert.equal(res.provider, null)
    assert.equal(res.model, null)
  }
  // only missing / undefined falls back to the follow-main default
  assert.equal(resolveBackgroundModel({ settings: { backgroundModel: {} }, env: {} }).mode, 'follow-main')
  assert.equal(resolveBackgroundModel({ settings: { backgroundModel: { mode: undefined } }, env: {} }).mode, 'follow-main')
  assert.equal(resolveBackgroundModel({ settings: {}, env: {} }).mode, 'follow-main')
  // env: present non-string / null fails closed; undefined is missing
  for (const raw of [null, 123, true, {}, []]) {
    const res = resolveBackgroundModel({ settings: {}, env: { LIFE_BACKGROUND_MODEL: raw } })
    assert.equal(res.ok, false, `env=${JSON.stringify(raw)}`)
    assert.equal(res.code, BACKGROUND_MODEL_INVALID)
    assert.equal(res.mode, 'off')
    assert.equal(res.source, 'env')
  }
  assert.equal(resolveBackgroundModel({ settings: {}, env: { LIFE_BACKGROUND_MODEL: undefined } }).mode, 'follow-main')
  // hand-edited ui-settings file with a non-string mode: invalid, not follow-main
  const dir = mkdtempSync(join(tmpdir(), 'life-bm-mode-'))
  try {
    writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ backgroundModel: { mode: 123 } }))
    const fromFile = resolveBackgroundModel({ root: dir, env: {} })
    assert.equal(fromFile.ok, false)
    assert.equal(fromFile.code, BACKGROUND_MODEL_INVALID)
    assert.equal(fromFile.mode, 'off')
    assert.equal(fromFile.source, 'ui-settings')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('FR-56: ui-settings hot read — resolver re-reads the file on every call (no restart)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-bm-hot-'))
  try {
    assert.equal(resolveBackgroundModel({ root: dir, env: {} }).mode, 'follow-main')
    writeUiSettings(dir, { backgroundModel: { mode: 'off' } })
    assert.equal(resolveBackgroundModel({ root: dir, env: {} }).mode, 'off')
    writeUiSettings(dir, { backgroundModel: { mode: 'dsh', provider: 'p1', model: 'm1' } })
    const dsh = resolveBackgroundModel({ root: dir, env: {} })
    assert.equal(dsh.current, 'p1/m1')
    assert.equal(dsh.source, 'ui-settings')
    // Switching back clears the stale provider/model (section is replaced).
    writeUiSettings(dir, { backgroundModel: { mode: 'follow-main' } })
    const again = resolveBackgroundModel({ root: dir, env: {} })
    assert.equal(again.current, 'follow-main')
    assert.equal(readUiSettings(dir).backgroundModel.provider, undefined)
    // A hand-edited invalid file is read fresh and reported as invalid.
    writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ backgroundModel: { mode: 'nope' } }))
    const bad = resolveBackgroundModel({ root: dir, env: {} })
    assert.equal(bad.ok, false)
    assert.equal(bad.invalid, true)
    assert.equal(bad.mode, 'off')
    // public view marks invalid:true.
    assert.equal(publicSettings(dir, { env: {} }).backgroundModel.invalid, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-bm-ui-'))
  const store = new LifeStore(join(dir, 'life.db'))
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'),
    token: UI_TOKEN, model: { provider: 'main-p', model: 'main-m' },
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const call = async (path, { method = 'GET', body } = {}) => {
    const headers = { 'x-life-ui-token': UI_TOKEN }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(base + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  try {
    store.ensureLifecycle('default')
    return await fn({ store, call, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('FR-56: GET/POST /api/settings/background-model — read/write, invalid rejected, audit + observability.model', async () => {
  await withServer(async ({ store, call, dir }) => {
    const initial = await call('/api/settings')
    assert.equal(initial.status, 200)
    assert.equal(initial.json.backgroundModel.mode, 'follow-main')
    assert.equal(initial.json.backgroundModel.invalid, false)
    assert.deepEqual(initial.json.backgroundModel.resolved, { provider: 'main-p', model: 'main-m' })
    assert.equal(initial.json.backgroundModel.noticeSeenAt, null)

    // Save a valid dsh route; audit row records field values only.
    const saved = await call('/api/settings/background-model', {
      method: 'POST', body: { mode: 'dsh', provider: 'p1', model: 'm1' },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.ok, true)
    assert.equal(saved.json.backgroundModel.current, 'p1/m1')
    assert.equal(saved.json.backgroundModel.source, 'ui-settings')
    assert.ok(Number(saved.json.backgroundModel.noticeSeenAt) > 0)

    let rows = store.listAudit('default', 50)
    const changed = rows.find((row) => row.event === 'background_model_changed')
    assert.ok(changed, 'background_model_changed audit row expected')
    const payload = JSON.parse(changed.payload_json)
    assert.deepEqual(Object.keys(payload).sort(), ['from', 'model', 'noticeSeen', 'provider', 'to'])
    assert.equal(payload.from, 'follow-main')
    assert.equal(payload.to, 'p1/m1')
    assert.equal(payload.provider, 'p1')
    assert.equal(payload.model, 'm1')
    assert.equal(payload.noticeSeen, true)

    // /api/observability.model shape.
    let obs = await call('/api/observability')
    assert.equal(obs.status, 200)
    assert.equal(obs.json.model.current, 'p1/m1')
    assert.equal(obs.json.model.resolved, null)
    assert.equal(obs.json.model.lastSwitch.from, 'follow-main')
    assert.equal(obs.json.model.lastSwitch.to, 'p1/m1')
    assert.equal(obs.json.model.lastSwitch.noticeSeen, true)
    assert.equal(obs.json.model.lastError, null)

    // Invalid POST: 400 BACKGROUND_MODEL_INVALID, nothing rewritten, audit error code.
    const bad = await call('/api/settings/background-model', {
      method: 'POST', body: { mode: 'dsh', provider: 'p1' },
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.ok, false)
    assert.equal(bad.json.code, BACKGROUND_MODEL_INVALID)
    const afterBad = await call('/api/settings')
    assert.equal(afterBad.json.backgroundModel.current, 'p1/m1')
    obs = await call('/api/observability')
    assert.equal(obs.json.model.lastError.code, BACKGROUND_MODEL_INVALID)
    rows = store.listAudit('default', 50)
    assert.ok(rows.some((row) => row.event === 'background_model_invalid'))

    // Switch to off, then follow-main (stale provider/model cleared).
    const off = await call('/api/settings/background-model', { method: 'POST', body: { mode: 'off' } })
    assert.equal(off.status, 200)
    assert.equal(off.json.backgroundModel.current, 'off')
    assert.equal(off.json.backgroundModel.resolved, null)
    const follow = await call('/api/settings/background-model', { method: 'POST', body: { mode: 'follow-main' } })
    assert.equal(follow.status, 200)
    assert.equal(follow.json.backgroundModel.mode, 'follow-main')
    assert.deepEqual(follow.json.backgroundModel.resolved, { provider: 'main-p', model: 'main-m' })
    assert.equal((await call('/api/settings')).json.backgroundModel.provider, null)

    // No secret/body leaked into audit payloads (field whitelist).
    const auditText = JSON.stringify(store.listAudit('default', 100))
    assert.equal(auditText.includes('prompt'), false)
    assert.equal(auditText.includes('message'), false)

    // GET /api/settings flags a hand-edited invalid selection as invalid:true.
    writeFileSync(join(dir, 'ui-settings.json'), JSON.stringify({ backgroundModel: { mode: 'bogus' } }))
    const invalidView = await call('/api/settings')
    assert.equal(invalidView.status, 200)
    assert.equal(invalidView.json.backgroundModel.invalid, true)
    assert.equal(invalidView.json.backgroundModel.mode, 'off')
    assert.equal(invalidView.json.backgroundModel.code, BACKGROUND_MODEL_INVALID)
    assert.equal(invalidView.json.backgroundModel.current, 'off')
  })
})

test('FR-56: 3210 server without injected truth reports follow-main unresolved; bridge file resolves it (hot read)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-bm-ui-unresolved-'))
  const store = new LifeStore(join(dir, 'life.db'))
  const server = createLifeUiServer({
    store, dbPath: join(dir, 'life.db'), backupDir: join(dir, 'backups'), token: UI_TOKEN,
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const getSettings = async () => {
    const res = await fetch(`${base}/api/settings`, { headers: { 'x-life-ui-token': UI_TOKEN } })
    assert.equal(res.status, 200)
    return res.json()
  }
  try {
    store.ensureLifecycle('default')
    const initial = await getSettings()
    const bm = initial.backgroundModel
    assert.equal(bm.mode, 'follow-main')
    assert.equal(bm.resolved, null, 'no injected/env/file truth -> unresolved, never a fake default')
    const bmText = JSON.stringify(bm)
    assert.equal(bmText.includes(DEFAULT_MAIN_PROVIDER), false)
    assert.equal(bmText.includes(DEFAULT_MAIN_MODEL), false)

    // capture's bridge file supplies the real plugin config main chain (hot read).
    writeFileSync(join(dir, PLUGIN_MAIN_FILE), JSON.stringify({ v: 1, provider: 'real-p', model: 'real-m' }))
    const withBridge = await getSettings()
    assert.deepEqual(withBridge.backgroundModel.resolved, { provider: 'real-p', model: 'real-m' })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FR-56 v2.0.0 DoD ④ golden (v2.1.1: +process_model): no consumer reads backgroundModel; egress surfaces 14; only FR-63 allowlist consumes process_model', () => {
  // The selection is pre-configuration only: no runtime source may read it.
  const captureSource = readFileSync(join(HERE, '..', 'dsh-life-bundle', 'capture.js'), 'utf8')
  assert.equal(/backgroundModel|LIFE_BACKGROUND_MODEL/.test(captureSource), false, 'capture.js must not read backgroundModel')
  const coreSource = readFileSync(join(HERE, 'core.mjs'), 'utf8')
  assert.equal(/backgroundModel|LIFE_BACKGROUND_MODEL/.test(coreSource), false, 'core.mjs must not read backgroundModel')
  // v2.1.1: FR-63 ships the data-free probe consumer. Only the listed files
  // may mention or consume `process_model`; every other runtime source must
  // stay free of it (the probe is the single consumer, not a process).
  const fr63Allowed = new Set([
    'budget.mjs', 'egress-coverage.mjs', 'life-switches.mjs', 'process-model.mjs',
    'process-registry.mjs', 'process-workspace.mjs', 'habit-hint.mjs',
    // v2.2: +real call — call module + the two whitelisted summary sources.
    'process-model-call.mjs', 'process-narrative.mjs', 'process-metacognition.mjs',
    'ui.mjs', 'observability.mjs',
  ])
  const sources = readdirSync(HERE).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
  for (const name of sources) {
    if (fr63Allowed.has(name)) continue
    const text = readFileSync(join(HERE, name), 'utf8')
    assert.equal(text.includes('process_model'), false, `${name} must not consume process_model (only the FR-63 allowlist may)`)
  }
  // v2.2: +real call — modelCall is true for the whitelist only.
  assert.deepEqual(
    PROCESSES.filter((entry) => entry.modelCall === true).map((entry) => entry.id),
    ['metacognition', 'narrative'],
    'modelCall whitelist = narrative + metacognition',
  )
  const probeSource = readFileSync(join(HERE, 'process-model.mjs'), 'utf8')
  assert.equal(/\.complete\s*\(/.test(probeSource), true, 'the probe is the FR-63 model caller')
  const callSource = readFileSync(join(HERE, 'process-model-call.mjs'), 'utf8')
  assert.equal(/\.complete\s*\(/.test(callSource), true, 'the real process call is the FR-63 model caller (v2.2)')
  // Egress surfaces: v2.0.0 13 → v2.1.1 14 (+process_model).
  assert.equal(Object.keys(SURFACES).length, 14)
  assert.equal(Object.keys(SURFACES).includes('PROCESS_MODEL'), true)
  assert.equal(Object.values(SURFACES).includes('process_model'), true)
  // Existing 5 background call sites keep their config main-chain construction.
  for (const needle of [
    'resolveModelBudgetLimits',
    "maxSleepCallsPerDay: 6",
    "maxGraphExtractCallsPerDay: 2",
  ]) {
    assert.ok(readFileSync(join(HERE, 'budget.mjs'), 'utf8').includes(needle), `budget.mjs changed: ${needle}`)
  }
})
