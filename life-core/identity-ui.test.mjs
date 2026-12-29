/**
 * 2026-12-28 owner: 3210 /api/identity — read the identity contract, save a new
 * version (owner-approved), validate input, and audit. Real HTTP, temp files.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-identity-test-token-2026'

async function withServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-identity-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed-hash' })
  store.ensureIdentityContract('default')
  const gov = new GovernanceLedger(':memory:')
  store.attachGovernance(gov)
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN, governance: gov })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const call = async (path, { method = 'GET', body, token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  const raw = (path, { token = UI_TOKEN } = {}) => {
    const headers = {}
    if (token) headers['x-life-ui-token'] = token
    return fetch(`http://127.0.0.1:${port}${path}`, { headers })
  }
  try {
    return await fn({ store, call, raw, dir })
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

test('GET /api/identity returns the seeded contract; a save creates v2 and audited, owner-approved', async () => {
  await withServer(async ({ store, call }) => {
    const before = await call('/api/identity')
    assert.equal(before.status, 200)
    assert.equal(before.json.identity.version, 1)
    assert.deepEqual(before.json.identity.constitutionCore, ['安全', '诚实', '非伤害', '边界'])

    const res = await call('/api/identity', {
      method: 'POST',
      body: {
        voiceAndName: { name: '小满', selfName: '我', tone: '克制，少用感叹号' },
        constitutionCore: ['诚实', '诚实', '不伤害'],
        mustKeep: ['不自称人类'],
        mayChange: ['diary', 'selfState'],
      },
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.identity.version, 2)
    assert.equal(res.json.identity.voiceAndName.name, '小满')
    assert.deepEqual(res.json.identity.constitutionCore, ['诚实', '不伤害'])
    assert.equal(res.json.identity.approvedBy, 'owner')
    assert.match(res.json.identity.summary, /名字：小满/)
    assert.match(res.json.identity.summary, /必须保留：不自称人类/)

    const latest = store.getIdentityContract('default')
    assert.equal(latest.version, 2)
    assert.equal(latest.previous_version_hash, before.json.identity.hash)
    assert.equal(latest.approved_by, 'owner')
    assert.ok(latest.audit_ref)
    const old = store.db.prepare('SELECT status FROM identity_contracts WHERE contract_id = ?').get(before.json.identity.contractId)
    assert.equal(old.status, 'superseded', 'the previous active version is superseded, not deleted')
    const audit = store.db.prepare("SELECT event, payload_json FROM audit_log WHERE event = 'identity_contract_updated'").get()
    assert.ok(audit, 'identity_contract_updated audit row is written')
    assert.equal(JSON.parse(audit.payload_json).version, 2)
  })
})

test('POST /api/identity rejects bad input without writing a new version', async () => {
  await withServer(async ({ store, call }) => {
    const bad = await call('/api/identity', { method: 'POST', body: { constitutionCore: [] } })
    assert.equal(bad.status, 400)
    assert.equal(store.getIdentityContract('default').version, 1)
    const long = await call('/api/identity', { method: 'POST', body: { constitutionCore: ['x'.repeat(41)] } })
    assert.equal(long.status, 400)
    const type = await call('/api/identity', { method: 'POST', body: { mayChange: 'diary' } })
    assert.equal(type.status, 400)
    assert.equal(store.getIdentityContract('default').version, 1)
  })
})

test('GET /api/identity needs the token like every other endpoint', async () => {
  await withServer(async ({ call }) => {
    const res = await call('/api/identity', { token: null })
    assert.equal(res.status, 401)
  })
})


test('v2.25: appearance + avatar round-trip; avatar route serves the file and is token-gated', async () => {
  await withServer(async ({ call, raw, dir }) => {
    const res = await call('/api/identity', {
      method: 'POST',
      body: {
        voiceAndName: { name: '大肥鱼', selfName: '我', tone: '短句具体', appearance: '蓝发、大鲸尾', avatar: 'identity-avatar.jpg' },
        constitutionCore: ['诚实'], mustKeep: [], mayChange: ['diary'],
      },
    })
    assert.equal(res.status, 200, JSON.stringify(res.json))
    assert.equal(res.json.identity.voiceAndName.appearance, '蓝发、大鲸尾')
    assert.equal(res.json.identity.voiceAndName.avatar, 'identity-avatar.jpg')
    assert.match(res.json.identity.summary, /样子：蓝发、大鲸尾/)

    const miss = await raw('/api/identity/avatar')
    assert.equal(miss.status, 404, 'no file yet → 404')
    writeFileSync(join(dir, 'identity-avatar.jpg'), Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]))
    const img = await raw('/api/identity/avatar')
    assert.equal(img.status, 200)
    assert.match(img.headers.get('content-type') || '', /image\/jpeg/)
    const bytes = Buffer.from(await img.arrayBuffer())
    assert.equal(bytes.length, 4)
    const noToken = await raw('/api/identity/avatar', { token: null })
    assert.equal(noToken.status, 401)

    const bad = await call('/api/identity', {
      method: 'POST',
      body: { voiceAndName: { appearance: 'x', avatar: '../secret.jpg' } },
    })
    assert.equal(bad.status, 400)
  })
})

test('v2.26: POST /api/identity/avatar uploads a PNG, bumps the contract, serves it, degrades recognition', async () => {
  const prev = process.env.LIFE_VISION_ENABLED
  process.env.LIFE_VISION_ENABLED = '0' // no real vision call in tests
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const dataUrl = 'data:image/png;base64,' + png.toString('base64')
    await withServer(async ({ call, raw, dir, store }) => {
      const up = await call('/api/identity/avatar', { method: 'POST', body: { dataUrl } })
      assert.equal(up.status, 200, JSON.stringify(up.json))
      assert.equal(up.json.avatar, 'identity-avatar.png')
      assert.equal(up.json.appearance, null)
      assert.equal(up.json.appearanceError, 'vision_disabled')
      assert.ok(existsSync(join(dir, 'identity-avatar.png')), 'file saved in the state root')
      assert.equal(store.getIdentityContract('default').voice_and_name.avatar, 'identity-avatar.png')
      assert.ok(store.getIdentityContract('default').version >= 2, 'a new contract version records the avatar filename')
      const got = await raw('/api/identity/avatar')
      assert.equal(got.status, 200)
      assert.match(got.headers.get('content-type') || '', /image\/png/)
      const bytes = Buffer.from(await got.arrayBuffer())
      assert.deepEqual(bytes, png)
      const audit = store.db.prepare("SELECT event FROM audit_log WHERE event = 'identity_avatar_updated'").get()
      assert.ok(audit, 'identity_avatar_updated audit row is written')

      const badData = await call('/api/identity/avatar', { method: 'POST', body: { dataUrl: 'nope' } })
      assert.equal(badData.status, 400)
      const badMagic = await call('/api/identity/avatar', { method: 'POST', body: { dataUrl: 'data:image/png;base64,' + Buffer.from('hello').toString('base64') } })
      assert.equal(badMagic.status, 400)
      const noToken = await call('/api/identity/avatar', { method: 'POST', body: { dataUrl }, token: null })
      assert.equal(noToken.status, 401)
    })
  } finally {
    if (prev === undefined) delete process.env.LIFE_VISION_ENABLED
    else process.env.LIFE_VISION_ENABLED = prev
  }
})

test('v2.26: upload route calls the vision channel and returns appearance text', async () => {
  const http = await import('node:http')
  let seenBody = null
  const stub = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seenBody = JSON.parse(raw)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '蓝发大鲸尾' } }] }))
    })
  })
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve))
  const port = stub.address().port
  const prev = { url: process.env.LIFE_VISION_URL, key: process.env.LIFE_VISION_KEY, enabled: process.env.LIFE_VISION_ENABLED }
  process.env.LIFE_VISION_URL = `http://127.0.0.1:${port}/v1/chat/completions`
  process.env.LIFE_VISION_KEY = 'test-vision-key'
  delete process.env.LIFE_VISION_ENABLED
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6])
    const up = await withServer(async ({ call }) => call('/api/identity/avatar', {
      method: 'POST', body: { dataUrl: 'data:image/png;base64,' + png.toString('base64') },
    }))
    assert.equal(up.status, 200, JSON.stringify(up.json))
    assert.equal(up.json.appearance, '蓝发大鲸尾')
    assert.equal(up.json.appearanceError, null)
    assert.ok(seenBody, 'vision endpoint was called')
    const part = seenBody.messages[0].content[1]
    assert.equal(part.type, 'image_url')
    assert.match(part.image_url.url, /^data:image\/png;base64,/)
  } finally {
    for (const [k, v] of Object.entries({ LIFE_VISION_URL: prev.url, LIFE_VISION_KEY: prev.key, LIFE_VISION_ENABLED: prev.enabled })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
    await new Promise((resolve) => stub.close(resolve))
  }
})

test('v2.26: 3210 page allows blob: images, has the picture upload control, and says 形象图', async () => {
  await withServer(async ({ raw }) => {
    const res = await raw('/')
    const html = await res.text()
    const csp = res.headers.get('content-security-policy') || ''
    assert.match(csp, /img-src 'self' data: blob:/, 'blob: object URLs must be allowed (root cause fix)')
    assert.match(html, /id="identityAvatarFile"/)
    assert.match(html, /它的形象图/)
    assert.ok(html.includes('.identity-avatar[hidden]{display:none}'), 'hidden must beat display:block')
    assert.ok(!html.includes("'content-type': 'image/*'"), 'bogus fetch header removed')
  })
})

test('v2.28: identity picture is enlarged (320px, max-width 100%, no crop) and clicking it opens the original', async () => {
  const { MESSAGES } = await import('./i18n.mjs')
  assert.ok(String(MESSAGES.zh['ui.1081'] || '').includes('原图'), 'zh hint exists')
  assert.ok(String(MESSAGES.en['ui.1081'] || '').includes('original'), 'en hint exists')
  await withServer(async ({ raw }) => {
    const res = await raw('/')
    const html = await res.text()
    assert.ok(html.includes('.identity-avatar{width:320px;max-width:100%;height:auto;object-fit:contain'), 'picture enlarged, no crop')
    assert.ok(!html.includes('max-height:96px'), 'no 96px crop left')
    assert.ok(!html.includes('.identity-avatar{width:96px'), 'old 96px rule gone')
    assert.ok(html.includes('id="identityAvatarHint"'), 'hint under the picture')
    assert.ok(html.includes('点形象图可看原图'), 'hint text rendered')
    assert.ok(html.includes('function openIdentityAvatarOriginal'), 'click handler defined')
    assert.ok(html.includes("window.open(img.dataset.objectUrl, '_blank', 'noopener')"), 'opens original in a new tab')
    assert.ok(html.includes('img.onclick = function () { openIdentityAvatarOriginal(img); }'), 'img wired to the click handler')
  })
})

test('v2.29: avatar upload limit is 5MB (3MB accepted, over 5MB rejected) and the page says 5MB', async () => {
  const prev = process.env.LIFE_VISION_ENABLED
  process.env.LIFE_VISION_ENABLED = '0'
  try {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const big = Buffer.alloc(3 * 1024 * 1024)
    pngMagic.copy(big)
    const over = Buffer.alloc(5 * 1024 * 1024 + 1)
    pngMagic.copy(over)
    await withServer(async ({ call, raw }) => {
      const up = await call('/api/identity/avatar', { method: 'POST', body: { dataUrl: 'data:image/png;base64,' + big.toString('base64') } })
      assert.equal(up.status, 200, JSON.stringify(up.json).slice(0, 200))
      assert.equal(up.json.ok, true)
      const tooBig = await call('/api/identity/avatar', { method: 'POST', body: { dataUrl: 'data:image/png;base64,' + over.toString('base64') } })
      assert.equal(tooBig.status, 400)
      assert.equal(tooBig.json.error, 'avatar_too_large')
      const html = await (await raw('/')).text()
      assert.ok(html.includes('≤5MB'), 'page copy says 5MB')
      assert.ok(html.includes('file.size > 5242880'), 'client-side limit is the 5MB constant')
    })
  } finally {
    if (prev === undefined) delete process.env.LIFE_VISION_ENABLED
    else process.env.LIFE_VISION_ENABLED = prev
  }
})

test('v2.30: upload writes the recognised appearance into the same contract version, and the page handler does not call a local setVal', async () => {
  const http = await import('node:http')
  const stub = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '蓝发大鲸尾的三视图' } }] }))
    })
  })
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve))
  const port = stub.address().port
  const prev = { url: process.env.LIFE_VISION_URL, key: process.env.LIFE_VISION_KEY, enabled: process.env.LIFE_VISION_ENABLED }
  process.env.LIFE_VISION_URL = `http://127.0.0.1:${port}/v1/chat/completions`
  process.env.LIFE_VISION_KEY = 'test-vision-key'
  delete process.env.LIFE_VISION_ENABLED
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8])
    await withServer(async ({ call, raw, store }) => {
      const before = store.getIdentityContract('default').version
      const up = await call('/api/identity/avatar', {
        method: 'POST', body: { dataUrl: 'data:image/png;base64,' + png.toString('base64') },
      })
      assert.equal(up.status, 200, JSON.stringify(up.json).slice(0, 200))
      assert.equal(up.json.appearance, '蓝发大鲸尾的三视图')
      assert.equal(up.json.appearanceError, null)
      const contract = store.getIdentityContract('default')
      assert.equal(contract.voice_and_name.appearance, '蓝发大鲸尾的三视图', 'appearance is saved in the contract, not just returned')
      assert.equal(contract.voice_and_name.avatar, 'identity-avatar.png')
      assert.equal(contract.version, before + 1, 'one upload = exactly one new contract version (avatar + appearance together)')
      const audit = store.db.prepare("SELECT event FROM audit_log WHERE event = 'identity_appearance_recognized'").get()
      assert.ok(audit, 'identity_appearance_recognized audit row is written')
      const html = await (await raw('/')).text()
      const start = html.indexOf('async function uploadIdentityAvatar()')
      assert.ok(start >= 0, 'uploadIdentityAvatar present')
      const end = html.indexOf('function identityLines(', start)
      const body = html.slice(start, end)
      assert.ok(!/\bsetVal\(/.test(body), 'uploadIdentityAvatar must not call the refreshIdentityCard-local setVal')
      assert.ok(body.includes("document.getElementById('identityAppearance')"), 'writes the textarea via the DOM directly')
    })
  } finally {
    for (const [k, v] of Object.entries({ LIFE_VISION_URL: prev.url, LIFE_VISION_KEY: prev.key, LIFE_VISION_ENABLED: prev.enabled })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
    await new Promise((resolve) => stub.close(resolve))
  }
})

test('v2.34: persona textarea on the settings card + POST /api/identity round-trip + summary line', async () => {
  await withServer(async ({ call, raw }) => {
    const html = await (await raw('/')).text()
    assert.ok(html.includes('id="identityPersona"'), 'persona textarea present')
    assert.ok(html.includes('maxlength="600"'), 'persona textarea is capped at 600')
    assert.ok(html.includes('性格与说话方式'), 'zh label for the persona field')
    const res = await call('/api/identity', {
      method: 'POST',
      body: {
        voiceAndName: { name: '蓝色大肥鱼', selfName: '我', tone: '软糯慢半拍', appearance: '蓝发少女', persona: '安静内省、谦逊温柔；说话软软的。' },
        constitutionCore: ['诚实'], mustKeep: ['不编造'], mayChange: ['diary'],
      },
    })
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 200))
    assert.equal(res.json.identity.voiceAndName.persona, '安静内省、谦逊温柔；说话软软的。')
    assert.match(res.json.identity.summary, /性格与说话：安静内省、谦逊温柔；说话软软的。/)
    const tooLong = await call('/api/identity', { method: 'POST', body: { voiceAndName: { persona: 'x'.repeat(601) } } })
    assert.equal(tooLong.status, 400)
  })
})
