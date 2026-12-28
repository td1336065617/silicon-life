/**
 * v2.9.0 身份契约自提议：draft 清洗/摘要、proposed 上限/去重、approve → 新契约版本（旧版 superseded）、
 * reject 永久不生效、非 proposed 不可再决定、HTTP 三端点。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  normalizeIdentityDraft, summarizeIdentityDraft, createIdentityProposal, listIdentityProposals, decideIdentityProposal,
} from './identity-proposal.mjs'
import { GovernanceLedger } from './governance-ledger.mjs'
import { createLifeUiServer } from './ui.mjs'

const UI_TOKEN = 'ui-identity-proposal-test-2026'

function seedStore(store) {
  store.addSubject('default', 'test')
  store.createGenesis({ subjectId: 'default', createdBy: 'owner', host: 'local', seedHash: 'seed' })
  store.createIdentityContract({ subjectId: 'default', approvedBy: 'owner' })
  store.ensureLifecycle('default')
}

test('draft: normalize/summarize; create → proposed; approve → new contract version, old superseded', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    seedStore(store)
    const before = store.getIdentityContract('default')
    assert.equal(before.version, 1)
    const draft = { voiceAndName: { name: ' 怀远 ', tone: '松一点', junk: 42 }, constitutionCore: ['安全', '诚实'], bogus: true }
    const norm = normalizeIdentityDraft(draft)
    assert.deepEqual(norm.voiceAndName, { name: '怀远', tone: '松一点' })
    assert.deepEqual(norm.constitutionCore, ['安全', '诚实'])
    assert.equal('bogus' in norm, false)
    assert.equal(summarizeIdentityDraft(norm).includes('名字：怀远'), true)
    assert.equal(normalizeIdentityDraft(null), null)
    assert.equal(normalizeIdentityDraft({}), null)

    const created = createIdentityProposal(store.db, {
      draft, summary: '想把名字定为怀远，口吻松一点', rationale: '自状态里一直这样', now: 1000,
    })
    assert.equal(created.ok, true)
    assert.equal(created.duplicate, false)
    const decided = decideIdentityProposal(store, { id: created.id, decision: 'approve', now: 2000 })
    assert.equal(decided.ok, true)
    assert.equal(decided.status, 'approved')
    assert.equal(decided.version, 2)
    const after = store.getIdentityContract('default')
    assert.equal(after.version, 2)
    assert.equal(after.voice_and_name.name, '怀远')
    assert.equal(after.voice_and_name.tone, '松一点')
    assert.equal(after.approved_by, 'owner')
    assert.equal(after.audit_ref, `identity-proposal:${created.id}`)
    assert.equal(store.db.prepare('SELECT status FROM identity_contracts WHERE contract_id = ?').get(before.contract_id).status, 'superseded')
    assert.equal(after.constitution_core.includes('安全'), true)
    assert.equal(decideIdentityProposal(store, { id: created.id, decision: 'approve' }).code, 'IDENTITY_PROPOSAL_NOT_PROPOSED')
  } finally { store.close() }
})

test('reject is final; proposed cap of 3; duplicate summary returns the same id', () => {
  const store = new LifeStore(':memory:', { backup: false })
  try {
    seedStore(store)
    const now = 50_000_000_000
    const ids = []
    for (let i = 0; i < 3; i += 1) {
      const res = createIdentityProposal(store.db, { draft: { voiceAndName: { tone: `口吻${i}` } }, now: now + i })
      assert.equal(res.ok, true)
      ids.push(res.id)
    }
    const full = createIdentityProposal(store.db, { draft: { voiceAndName: { tone: '第四条' } }, now })
    assert.equal(full.ok, false)
    assert.equal(full.code, 'IDENTITY_PROPOSAL_LIMIT')
    assert.equal(decideIdentityProposal(store, { id: ids[0], decision: 'reject', now }).status, 'rejected')
    assert.equal(decideIdentityProposal(store, { id: ids[0], decision: 'approve' }).code, 'IDENTITY_PROPOSAL_NOT_PROPOSED')
    const again = createIdentityProposal(store.db, { draft: { voiceAndName: { tone: '口吻0' } }, now: now + 5 })
    assert.equal(again.ok, true)
    assert.equal(again.duplicate, true, 'same summary within 30 days → same id')
    assert.equal(again.id, ids[0])
    assert.equal(createIdentityProposal(store.db, { draft: {}, now }).code, 'IDENTITY_DRAFT_EMPTY')
    assert.equal(decideIdentityProposal(store, { id: ids[1], decision: 'maybe' }).code, 'IDENTITY_PROPOSAL_BAD_DECISION')
    assert.equal(listIdentityProposals(store.db, 'default').length, 3)
    // v2.13.0 审计 A-5：只有 owner 能批（传别的 by 一律拒绝，提案保持 proposed）。
    const before = store.getIdentityContract('default').version
    const notOwner = decideIdentityProposal(store, { id: ids[1], decision: 'approve', by: 'system' })
    assert.equal(notOwner.ok, false)
    assert.equal(notOwner.code, 'IDENTITY_PROPOSAL_NOT_OWNER')
    assert.equal(store.db.prepare('SELECT status FROM identity_proposals WHERE id = ?').get(ids[1]).status, 'proposed')
    assert.equal(store.getIdentityContract('default').version, before)
  } finally { store.close() }
})

test('HTTP: create → list → approve (contract v+1), bad draft 400, no token 401', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-ui-identity-proposal-'))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath)
  seedStore(store)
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
    const created = await call('/api/identity-proposal/create', { method: 'POST', body: { draft: { voiceAndName: { name: '怀远' } }, rationale: '想试试' } })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    assert.equal(created.json.proposal.status, 'proposed')
    assert.ok(created.json.proposal.summary.includes('怀远'))
    const id = created.json.proposal.id
    const bad = await call('/api/identity-proposal/create', { method: 'POST', body: { draft: {} } })
    assert.equal(bad.status, 400)
    const list = await call('/api/identity-proposals')
    assert.equal(list.json.proposals.length, 1)
    const approved = await call('/api/identity-proposal/decide', { method: 'POST', body: { id, decision: 'approve' } })
    assert.equal(approved.status, 200, JSON.stringify(approved.json))
    assert.equal(approved.json.proposal.status, 'approved')
    assert.equal(store.getIdentityContract('default').voice_and_name.name, '怀远')
    assert.equal(store.getIdentityContract('default').version, 2)
    const again = await call('/api/identity-proposal/decide', { method: 'POST', body: { id, decision: 'approve' } })
    assert.equal(again.status, 400)
    const unauth = await call('/api/identity-proposals', { token: null })
    assert.equal(unauth.status, 401)
    const audit = store.db.prepare("SELECT event FROM audit_log WHERE event LIKE 'identity_proposal_%' ORDER BY created_at, event").all().map((r) => r.event)
    assert.ok(audit.includes('identity_proposal_created') && audit.includes('identity_proposal_approved'))
  } finally {
    await new Promise((resolve) => server.close(() => resolve()))
    try { store.close() } catch {}
    try { gov.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
