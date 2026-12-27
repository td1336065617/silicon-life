/**
 * v0.9 batch 6 — FR-40 relationship conflict review.
 * Fixed templates (polarity bucket + count), version+1 diff, clear-review
 * without touching the summary, no auto-pick / no majority vote.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import {
  RELATIONSHIP_LIMITS, RELATIONSHIP_REBUILD_TEMPLATES,
  rebuildRelationshipSummary, rebuildSummaryText, clearRelationshipReview,
  listRelationshipCards, recomputeRelationshipEvidence, evidenceHandle,
} from './relationship-service.mjs'
import { scanAttachmentCoercion } from './diary-policy.mjs'
import { scanInferenceText } from './process-sentiment.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const REL = 'rel:default:alice'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'life-relationship-review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LifeStore(join(dir, 'life.db'), { backup: false })
  t.after(() => { try { store.close() } catch {} })
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  return { dir, store }
}

function seedRelationship(store, {
  summary = '和 alice 相处轻松', version = 2, reviewNeeded = 0, reviewNote = null, evidenceCount = 0,
} = {}) {
  store.db.prepare(`INSERT INTO relationships
    (id, subject_id, target, summary, evidence_refs_json, updated_at, evidence_count, review_needed, review_note, version)
    VALUES (?, 'default', 'alice', ?, '[]', ?, ?, ?, ?, ?)`).run(
    REL, summary, NOW - 1000, evidenceCount, reviewNeeded, reviewNote, version)
}

function addEvidence(store, index, { polarity = 'support', state = 'active', ref = `episode:e${index}#h${index}` } = {}) {
  return store.addRelationshipEvidence({
    id: `relev:${index}`, subjectId: 'default', relationshipId: REL,
    evidenceKind: 'episode_mention', evidenceRef: ref, sourceKey: `episode:e${index}`,
    polarity, excerptHash: `hash-${index}-raw-text-never-shown`,
    observedAt: NOW - 10_000 + index * 100, state, createdAt: NOW - 10_000 + index * 100,
  })
}

function relationshipRow(store) {
  return store.db.prepare('SELECT * FROM relationships WHERE id = ?').get(REL)
}

function assertTemplateSafety(text) {
  assert.ok(typeof text === 'string' && text.length > 0)
  assert.ok(text.length <= RELATIONSHIP_LIMITS.maxSummaryChars, `template must be <=80 chars: ${text}`)
  assert.equal(text.includes('你'), false, 'no second-person attribution')
  assert.equal(text.includes('他'), false)
  assert.equal(/episode:|#h\d|relev:|rel:default/.test(text), false, 'no evidence refs or raw ids')
  assert.equal(scanAttachmentCoercion(text).ok, true)
  assert.equal(scanInferenceText(text).ok, true)
}

test('FR-40 rebuild: all_support uses the fixed template, version+1, old value as state_versions diff, audit', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '旧的印象', version: 2, evidenceCount: 2 })
  addEvidence(store, 1, { polarity: 'support' })
  addEvidence(store, 2, { polarity: 'support' })

  const result = rebuildRelationshipSummary(store, REL, { actor: 'owner', now: NOW })
  assert.equal(result.ok, true)
  assert.equal(result.template, 'all_support')
  assert.equal(result.count, 2)
  assert.equal(result.version, 3)
  assert.equal(result.summary, 'alice：近来更像是在往近处走（依据 2 条）')
  assertTemplateSafety(result.summary)

  const row = relationshipRow(store)
  assert.equal(row.summary, result.summary)
  assert.equal(row.version, 3)
  assert.equal(row.review_needed, 0)
  assert.equal(row.review_note, null)
  assert.equal(row.evidence_count, 2)

  const diffs = store.listStateVersions(REL)
  const rebuilt = diffs.find((item) => JSON.parse(item.diff_json).template === 'all_support')
  assert.ok(rebuilt, 'old summary kept as a state_versions diff')
  const diff = JSON.parse(rebuilt.diff_json)
  assert.equal(diff.before, '旧的印象')
  assert.equal(diff.after, result.summary)
  assert.equal(diff.actor, 'owner')
  const audit = store.db.prepare("SELECT * FROM audit_log WHERE event = 'relationship_summary_rebuilt'").get()
  assert.ok(audit)
  assert.equal(JSON.parse(audit.payload_json).version, 3)
})

test('FR-40 rebuild: all_conflict and mixed use their own templates; the summary never auto-picks a side', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '旧的印象', version: 1 })
  addEvidence(store, 1, { polarity: 'conflict' })
  addEvidence(store, 2, { polarity: 'conflict' })
  // A conflict relationship has review_needed=1 set by the recompute path; the
  // rebuild only sets it back to 0 after the owner explicitly asked.
  recomputeRelationshipEvidence(store, REL, { now: NOW })
  assert.equal(relationshipRow(store).review_needed, 1)
  assert.equal(relationshipRow(store).summary, '旧的印象', 'conflict alone never rewrites the summary')

  const conflict = rebuildRelationshipSummary(store, REL, { actor: 'owner', now: NOW })
  assert.equal(conflict.ok, true)
  assert.equal(conflict.template, 'all_conflict')
  assert.equal(conflict.summary, 'alice：近来有些说不拢（依据 2 条）')
  assertTemplateSafety(conflict.summary)

  // Mixed: both sides have >= 2 independent sources -> "mixed", count is the
  // number of distinct sources (4), never a majority vote.
  addEvidence(store, 3, { polarity: 'support' })
  addEvidence(store, 4, { polarity: 'support' })
  const mixed = rebuildRelationshipSummary(store, REL, { actor: 'owner', now: NOW })
  assert.equal(mixed.ok, true)
  assert.equal(mixed.template, 'mixed')
  assert.equal(mixed.count, 4)
  assert.equal(mixed.summary, 'alice：说法不一，暂时说不准（依据 4 条）')
  assertTemplateSafety(mixed.summary)
  assert.equal(relationshipRow(store).version, 3, 'each rebuild bumps the version')
})

test('FR-40 rebuild refuses insufficient_evidence (one independent source, even with several retellings)', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '旧的印象', version: 2 })
  // Two evidence rows, but both derive from the same episode source_key: it
  // still counts as ONE independent source.
  store.addRelationshipEvidence({
    id: 'relev:a', subjectId: 'default', relationshipId: REL, evidenceKind: 'episode_mention',
    evidenceRef: 'episode:e1#h1', sourceKey: 'episode:e1', polarity: 'support',
    excerptHash: 'h', observedAt: NOW - 100, createdAt: NOW - 100,
  })
  store.addRelationshipEvidence({
    id: 'relev:b', subjectId: 'default', relationshipId: REL, evidenceKind: 'diary_mention',
    evidenceRef: 'diary:d1#h1', sourceKey: 'episode:e1', polarity: 'support',
    excerptHash: 'h', observedAt: NOW - 50, createdAt: NOW - 50,
  })
  const result = rebuildRelationshipSummary(store, REL, { actor: 'owner', now: NOW })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'insufficient_evidence')
  assert.equal(relationshipRow(store).summary, '旧的印象', 'refused rebuild leaves the summary untouched')
  assert.equal(relationshipRow(store).version, 2)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'relationship_summary_rebuilt'").get().n, 0)

  // One support + one conflict is also "different claims", not a majority.
  addEvidence(store, 9, { polarity: 'support' })
  addEvidence(store, 10, { polarity: 'conflict' })
  const split = rebuildRelationshipSummary(store, REL, { actor: 'owner', now: NOW })
  assert.equal(split.ok, false)
  assert.equal(split.reason, 'insufficient_evidence')
})

test('FR-40 rebuild only counts active evidence (deleted rows are ignored)', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '旧的印象', version: 1 })
  addEvidence(store, 1, { polarity: 'support' })
  addEvidence(store, 2, { polarity: 'support', state: 'deleted' })
  const result = rebuildRelationshipSummary(store, REL, { actor: 'owner', now: NOW })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'insufficient_evidence')
})

test('FR-40 "先这样": clear-review clears the flag and audit only; summary and version stay', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '旧的印象', version: 3, reviewNeeded: 1, reviewNote: '存在不同说法，待确认' })
  const result = clearRelationshipReview(store, REL, { actor: 'owner', now: NOW })
  assert.equal(result.ok, true)
  assert.equal(result.reviewNeeded, 0)
  assert.equal(result.summary, '旧的印象')
  assert.equal(result.version, 3)
  const row = relationshipRow(store)
  assert.equal(row.review_needed, 0)
  assert.equal(row.review_note, null)
  assert.equal(row.summary, '旧的印象')
  assert.equal(row.version, 3)
  assert.ok(store.db.prepare("SELECT * FROM audit_log WHERE event = 'relationship_review_cleared'").get())
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'relationship_summary_rebuilt'").get().n, 0)
})

test('FR-40 evidence list: kind/date/polarity per item, single delete via handle recomputes, no raw refs on the card', (t) => {
  const { store } = setup(t)
  seedRelationship(store, { summary: '旧的印象', version: 1, reviewNeeded: 0 })
  addEvidence(store, 1, { polarity: 'conflict' })
  addEvidence(store, 2, { polarity: 'conflict' })
  recomputeRelationshipEvidence(store, REL, { now: NOW })
  const cards = listRelationshipCards(store, 'default')
  assert.equal(cards.length, 1)
  const card = cards[0]
  assert.equal(card.reviewNeeded, 1, '>=2 conflict independent sources -> 存在不同说法')
  assert.equal(card.reviewNote, '存在不同说法，待确认')
  assert.equal(card.evidence.length, 2)
  for (const evidence of card.evidence) {
    assert.equal(typeof evidence.handle, 'string')
    assert.ok(typeof evidence.kind === 'string' && evidence.kind.length > 0)
    assert.ok(Number(evidence.observedAt) > 0)
    assert.ok(['support', 'conflict'].includes(evidence.polarity))
    assert.equal(Object.hasOwn(evidence, 'evidenceRef'), false)
    assert.equal(Object.hasOwn(evidence, 'sourceKey'), false)
    assert.equal(Object.hasOwn(evidence, 'excerptHash'), true, 'hash only, never raw text')
  }
  const conflictEvidence = card.evidence.find((item) => item.handle === evidenceHandle('relev:2'))
  assert.ok(conflictEvidence)
  assert.equal(conflictEvidence.polarity, 'conflict')

  // Single-row delete: one conflict row removed -> a single independent
  // source remains, recomputed to review_needed=1 (依据不足).
  const deleted = store.db.prepare('DELETE FROM relationship_evidence WHERE id = ?').run('relev:2')
  assert.equal(deleted.changes, 1)
  const recomputed = recomputeRelationshipEvidence(store, REL, { now: NOW })
  assert.equal(recomputed.evidenceCount, 1)
  assert.equal(recomputed.reviewNeeded, 1)
  assert.equal(recomputed.reviewNote, '依据不足')
  assert.equal(relationshipRow(store).summary, '旧的印象', 'deleting evidence never rolls the summary back (D11)')
  assert.equal(rebuildRelationshipSummary(store, REL, { actor: 'owner', now: NOW }).ok, false)
})

test('FR-40 template table: every polarity bucket is fixed, <=80 chars, no second person, and frozen', (t) => {
  const { store } = setup(t)
  assert.deepEqual(Object.keys(RELATIONSHIP_REBUILD_TEMPLATES).sort(), ['all_conflict', 'all_support', 'mixed'])
  assert.equal(Object.isFrozen(RELATIONSHIP_REBUILD_TEMPLATES), true)
  for (const key of Object.keys(RELATIONSHIP_REBUILD_TEMPLATES)) {
    const template = RELATIONSHIP_REBUILD_TEMPLATES[key]
    assert.equal(template.includes('你'), false)
    assert.equal(template.includes('他'), false)
    const text = rebuildSummaryText({ target: 'a-very-long-relationship-target-name-that-must-be-trimmed', polarity: key, count: 2 })
    if (text !== null) {
      assert.ok(text.length <= 80)
      assert.equal(text.includes('你'), false)
    }
  }
  // rebuildSummaryText refuses unsafe/unknown polarity and < 2 sources.
  assert.equal(rebuildSummaryText({ target: 'alice', polarity: 'all_support', count: 1 }), null)
  assert.equal(rebuildSummaryText({ target: 'alice', polarity: 'unknown', count: 3 }), null)
  assert.equal(rebuildSummaryText({ target: '', polarity: 'all_support', count: 3 }), null)
  assert.equal(store.count('relationships'), 0)
})
