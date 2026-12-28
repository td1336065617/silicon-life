/**
 * v2.5.0 主动性 v1 — initiative（它想说的话）规则测试：来源生成/去重/上限/状态机/一次取用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  INITIATIVE_LIMITS, createInitiative, generateInitiatives, decideInitiative, takeApprovedInitiative, listInitiatives,
} from './initiative.mjs'

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'life-initiative-'))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  try { return fn(store.db, dir, store) } finally { try { store.close() } catch {}; rmSync(dir, { recursive: true, force: true }) }
}

test('create: validates text/kind/length, dedupes same content within 30 days', () => {
  withStore((db) => {
    const now = 10_000_000_000
    const a = createInitiative(db, { content: '  想问 <你> 今天\n好吗  ', now })
    assert.equal(a.ok, true)
    assert.equal(a.duplicate, false)
    const row = db.prepare('SELECT * FROM initiatives WHERE id = ?').get(a.id)
    assert.equal(row.content, '想问 你 今天 好吗')
    assert.equal(row.status, 'proposed')
    assert.equal(row.source, 'owner')
    const b = createInitiative(db, { content: '想问 你 今天 好吗', now: now + 1000 })
    assert.equal(b.ok, true)
    assert.equal(b.duplicate, true)
    assert.equal(b.id, a.id)
    assert.equal(createInitiative(db, { content: '   ', now }).ok, false)
    assert.equal(createInitiative(db, { content: 'x'.repeat(INITIATIVE_LIMITS.contentChars + 1), now }).code, 'INITIATIVE_TOO_LONG')
    assert.equal(createInitiative(db, { content: 'ok', kind: 'nope', now }).code, 'INITIATIVE_BAD_KIND')
  })
})

test('generate: overdue prospective + stale open decision, caps at 2/24h, skips closed or fresh items', () => {
  withStore((db) => {
    const now = 20_000_000_000
    db.prepare("INSERT INTO prospective_items (id, subject_id, content, trigger_json, due_at, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run('p1', 'default', '去看看牙医', '{}', now - 1000, 'active', now - 5000, now - 5000)
    db.prepare("INSERT INTO prospective_items (id, subject_id, content, trigger_json, due_at, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run('p2', 'default', '已经做完的事', '{}', now - 1000, 'done', now - 5000, now - 5000)
    db.prepare("INSERT INTO open_decisions (id, subject_id, question, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .run('d1', 'default', '要不要养猫', 'open', now - 72 * 3600 * 1000, now - 72 * 3600 * 1000)
    db.prepare("INSERT INTO open_decisions (id, subject_id, question, status, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .run('d2', 'default', '刚提的问题', 'open', now - 1000, now - 1000)
    const out = generateInitiatives(db, { now })
    assert.equal(out.created.length, 2, 'two auto proposals today')
    const rows = listInitiatives(db, { subjectId: 'default' })
    assert.ok(rows.some((r) => r.source === 'prospective' && r.source_ref === 'prospective:p1' && r.content.includes('去看看牙医')))
    assert.ok(rows.some((r) => r.source === 'open_decision' && r.content.includes('要不要养猫')))
    assert.equal(rows.some((r) => r.content.includes('已经做完的事')), false, 'closed prospective is skipped')
    assert.equal(rows.some((r) => r.content.includes('刚提的问题')), false, 'fresh open decision is skipped')
    assert.equal(generateInitiatives(db, { now: now + 1000 }).created.length, 0, 'same-day cap holds')
    assert.equal(generateInitiatives(db, { now: now + 25 * 3600 * 1000 }).created.length, 0, 'still-active proposals block the same source/content')
  })
})

test('decide: only proposed can be decided; take returns approved once and marks used', () => {
  withStore((db) => {
    const now = 30_000_000_000
    const a = createInitiative(db, { content: '想问你一件事', now })
    assert.equal(takeApprovedInitiative(db, { subjectId: 'default', now }), null, 'proposed is not injected')
    assert.equal(decideInitiative(db, { id: a.id, decision: 'approve', now }).status, 'approved')
    assert.equal(decideInitiative(db, { id: a.id, decision: 'decline', now }).code, 'INITIATIVE_NOT_PROPOSED')
    const taken = takeApprovedInitiative(db, { subjectId: 'default', now })
    assert.equal(taken.id, a.id)
    assert.equal(taken.status, 'used')
    assert.equal(db.prepare('SELECT status FROM initiatives WHERE id = ?').get(a.id).status, 'used')
    assert.equal(takeApprovedInitiative(db, { subjectId: 'default', now }), null, 'used is consumed once')
    assert.equal(decideInitiative(db, { id: 'missing', decision: 'approve' }).code, 'INITIATIVE_NOT_FOUND')
    assert.equal(decideInitiative(db, { id: a.id, decision: 'maybe' }).code, 'INITIATIVE_BAD_DECISION')
  })
})

test('declined is never injected; proposed limit of 5 holds', () => {
  withStore((db) => {
    const now = 40_000_000_000
    const ids = []
    for (let i = 0; i < 5; i++) { const r = createInitiative(db, { content: '想法 ' + i, now: now + i }); assert.equal(r.ok, true); ids.push(r.id) }
    assert.equal(createInitiative(db, { content: '第六条', now }).code, 'INITIATIVE_PROPOSED_LIMIT')
    decideInitiative(db, { id: ids[0], decision: 'decline', now })
    assert.equal(createInitiative(db, { content: '第六条', now }).ok, true, 'declined frees a proposed slot')
    assert.equal(takeApprovedInitiative(db, { subjectId: 'default', now }), null, 'declined/proposed are never taken')
  })
})
