/**
 * v2.12.0「模型写身份候选」：沙箱工具 life_identity_propose → identity_proposals（proposed）
 * → owner 批准 → 身份契约版本 +1；HTTP：GET /api/identity-proposals 能看到候选，decide 生效。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from '../life-core/index.mjs'
import { GovernanceLedger } from '../life-core/governance-ledger.mjs'
import { createLifeUiServer } from '../life-core/ui.mjs'
import { decideIdentityProposal, listIdentityProposals } from '../life-core/identity-proposal.mjs'
import { createSandboxTools, IDENTITY_PROPOSE_TOOL } from './sandbox-tools.js'

const UI_TOKEN = 'ui-identity-propose-tool-test-2026'

function makeStore(subjectId = 's1') {
  const store = new LifeStore(':memory:')
  store.addSubject(subjectId, 'test subject')
  store.ensureGenesis({ subjectId, createdBy: 'owner', host: 'dsh', initialPermissions: { local: true, externalTools: false } })
  store.ensureLifecycle(subjectId)
  store.createIdentityContract({ subjectId, approvedBy: 'owner' })
  return store
}

function identityTool(store, subjectId = 's1') {
  const definition = createSandboxTools({ store, subjectId }).find((tool) => tool.name === IDENTITY_PROPOSE_TOOL)
  assert.ok(definition, 'life_identity_propose is registered')
  return definition
}

test('life_identity_propose: draft → proposal (proposed) → owner approve → contract version +1', async () => {
  const store = makeStore()
  try {
    const tool = identityTool(store)
    const signal = { signal: new AbortController().signal }
    const res = await tool.execute({
      name: '怀远', selfName: '我', tone: '松一点', constitutionCore: ['安全', '诚实'], rationale: '想换个说法',
    }, signal)
    assert.equal(res.ok, true)
    assert.equal(res.duplicate, false)
    assert.match(res.id, /^idp:/)
    assert.ok(String(res.summary).includes('怀远'))
    assert.equal(res.subjectId, 's1')
    const rows = listIdentityProposals(store.db, 's1')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'proposed')
    assert.equal(rows[0].rationale, '想换个说法')

    const decided = decideIdentityProposal(store, { id: res.id, subjectId: 's1', decision: 'approve' })
    assert.equal(decided.ok, true)
    assert.equal(decided.status, 'approved')
    const contract = store.getIdentityContract('s1')
    assert.equal(contract.version, 2, 'owner approval created the next version')
    assert.equal(contract.voice_and_name.name, '怀远')
    assert.equal(contract.approved_by, 'owner:owner')
    assert.equal(contract.audit_ref, `identity-proposal:${res.id}`)

    const rendered = tool.output.render({}, res)[0].text
    assert.ok(rendered.includes('needs owner approval'), 'tool output reminds that the owner must approve')
  } finally { store.close() }
})

test('life_identity_propose: empty draft and pending cap fail soft with ok:false + code', async () => {
  const store = makeStore()
  try {
    const tool = identityTool(store)
    const signal = { signal: new AbortController().signal }
    const empty = await tool.execute({}, signal)
    assert.equal(empty.ok, false)
    assert.equal(empty.error.code, 'IDENTITY_DRAFT_EMPTY')
    assert.ok(tool.output.render({}, empty)[0].text.includes('IDENTITY_DRAFT_EMPTY'))

    for (const [i, tone] of ['a', 'b', 'c'].entries()) {
      const created = await tool.execute({ tone }, signal)
      assert.equal(created.ok, true, `proposal ${i} created`)
      if (i === 0) {
        const dup = await tool.execute({ tone: 'a' }, signal)
        assert.equal(dup.ok, true)
        assert.equal(dup.duplicate, true, 'same summary within 30 days returns the same id')
        assert.equal(dup.id, created.id)
      }
    }
    const fourth = await tool.execute({ tone: 'd' }, signal)
    assert.equal(fourth.ok, false)
    assert.equal(fourth.error.code, 'IDENTITY_PROPOSAL_LIMIT')
  } finally { store.close() }
})

test('HTTP: proposals created by the tool are listed and approvable from the 3210 card endpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-idp-tool-http-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  store.addSubject('default', 'test')
  store.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed' })
  store.createIdentityContract({ subjectId: 'default', approvedBy: 'owner' })
  store.ensureLifecycle('default')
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
    return { status: res.status, json }
  }
  try {
    const tool = identityTool(store, 'default')
    const created = await tool.execute({ name: '怀远', tone: '更松一点', rationale: '自状态里一直这样' }, { signal: new AbortController().signal })
    assert.equal(created.ok, true)

    const list = await call('/api/identity-proposals')
    assert.equal(list.status, 200)
    const item = list.json.proposals.find((row) => row.id === created.id)
    assert.ok(item, 'proposal listed for the card')
    assert.equal(item.status, 'proposed')
    assert.ok(String(item.summary).includes('怀远'))
    assert.equal(item.rationale, '自状态里一直这样')

    const decided = await call('/api/identity-proposal/decide', { method: 'POST', body: { id: created.id, decision: 'approve' } })
    assert.equal(decided.status, 200, JSON.stringify(decided.json))
    assert.equal(decided.json.proposal.status, 'approved')
    const identity = await call('/api/identity')
    assert.equal(identity.json.identity.version, 2)

    const unauth = await call('/api/identity-proposals', { token: null })
    assert.equal(unauth.status, 401)
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
