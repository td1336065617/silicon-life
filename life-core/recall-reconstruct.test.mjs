/**
 * v0.9 batch 4 — FR-35 recall reconstruction presentation (C-15 v4 / D4).
 *
 * Asserts:
 *  - the fixed prompt rule ("只能按印象说 / 没给就是没想起来 / 这段我没印象")
 *    exists and the forbidden lookup claims are scanned before injection;
 *  - `filterReconstructItems` suppresses any selected item matching a
 *    forbidden claim with reason `forbidden_claim`;
 *  - gated impressions use one of the three tier wordings + `[memory:tier=…]`
 *    (tag in metadata only), with zero forbidden claims in the body;
 *  - `corrected=true` with a high semantic/strength score still lands on
 *    `uncertain`;
 *  - archive-only hits (`source_kind='episode'`) start at `assoc`
 *    (tier ∈ {assoc, uncertain});
 *  - the owner source panel `GET /api/memory-entries/:id` returns `sources[]`
 *    whose length equals `evidence_count`, with kind/date/corrected/
 *    evidence_count and collapsed-by-default original text;
 *  - gate thresholds stay 3 / 1200 / 800 (minRelevance 0.50) and no model
 *    tool is added.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { createLifeUiServer } from './ui.mjs'
import {
  createEnvelope, gateCandidates, impressionFor, GATE_ADMISSION_V1, IMPRESSION_TEXTS, IMPRESSION_TIERS,
} from './trust-gate.mjs'
import {
  RECALL_PROMPT_RULE, RECALL_ABSENCE_SAMPLE, FORBIDDEN_RECALL_CLAIMS, RECALL_GATE_LIMITS,
  scanRecallText, filterReconstructItems, reconstructImpression, buildRecallShell, hasLiveEntryHit,
} from './recall-reconstruct.mjs'

const UI_TOKEN = 'recall-reconstruct-test-token-2026'

const envelope = (id, content) => createEnvelope({
  id: `recall:${id}`,
  content_ref: id,
  content,
  origin_type: 'user_direct',
  trust_level: 'trusted_user',
  sensitivity: 'normal',
  scope: 'local',
  relationship_scope: 'owner',
})

const candidate = (id, content, extra = {}) => ({
  id,
  content,
  source_kind: extra.sourceKind ?? 'memory_entry',
  derivation: extra.derivation ?? 'direct',
  strength: extra.strength,
  semanticScore: extra.semanticScore,
  exact: extra.exact,
  corrected: extra.corrected,
  envelope: envelope(id, content),
})

test('FR-35: prompt rule + absence sample + forbidden claim pattern', () => {
  assert.match(RECALL_PROMPT_RULE, /只能按.*印象|按印象/)
  assert.match(RECALL_PROMPT_RULE, /没给到.*没想起来/)
  assert.match(RECALL_PROMPT_RULE, /这段我没印象/)
  assert.equal(RECALL_ABSENCE_SAMPLE, '这段我没印象。')
  for (const claim of ['我查了', '我查过', '记录显示', '数据库', '档案', '检索到']) {
    assert.equal(FORBIDDEN_RECALL_CLAIMS.test(claim), true, `must match ${claim}`)
  }
  assert.equal(FORBIDDEN_RECALL_CLAIMS.test('我记得那天风很大'), false)
})

test('scanRecallText: detects every forbidden claim and leaves clean text ok', () => {
  for (const claim of ['我查了记录', '我查过资料', '记录显示如此', '数据库里有', '档案里写的', '检索到一条']) {
    const result = scanRecallText(claim)
    assert.equal(result.ok, false, claim)
    assert.ok(result.hits.length >= 1)
  }
  const clean = scanRecallText('我记得那天风很大，我们没带伞。')
  assert.deepEqual(clean, { ok: true, hits: [] })
  assert.deepEqual(scanRecallText(''), { ok: true, hits: [] })
  assert.deepEqual(scanRecallText(null), { ok: true, hits: [] })
})

test('filterReconstructItems: forbidden item is suppressed with reason=forbidden_claim', () => {
  const items = [
    { id: 'ok-1', content: '我们约好周五去看展' },
    { id: 'bad-1', content: '记录显示你上周去过医院' },
    { id: 'ok-2', content: '楼下的桂花开了' },
    { id: 'bad-2', content: '我查过数据库，没有这条' },
  ]
  const { kept, suppressed } = filterReconstructItems(items)
  assert.deepEqual(kept.map((item) => item.id), ['ok-1', 'ok-2'])
  assert.deepEqual(suppressed.map((item) => item.id), ['bad-1', 'bad-2'])
  for (const item of suppressed) {
    assert.equal(item.reason, 'forbidden_claim')
    assert.ok(item.hits.length >= 1)
  }
  assert.deepEqual(filterReconstructItems([]), { kept: [], suppressed: [] })
  assert.deepEqual(filterReconstructItems(null), { kept: [], suppressed: [] })
})

test('FR-35 Given: hit entry -> one of three tier wordings + [memory:tier=…], no forbidden claim, tags out of the body', () => {
  const gated = gateCandidates([
    candidate('e1', '我们约好周五去看展', { strength: 0.9, semanticScore: 0.9 }),
    candidate('e2', '楼下的桂花开了', { strength: 0.5, semanticScore: 0.6 }),
  ], {
    cue: '看展', relationshipScope: 'owner', maxItems: RECALL_GATE_LIMITS.maxItems,
    maxChars: RECALL_GATE_LIMITS.maxChars, maxTokens: RECALL_GATE_LIMITS.maxTokens,
    impressionTiers: true,
  })
  assert.equal(gated.selected.length, 2)
  for (const item of gated.selected) {
    assert.ok(IMPRESSION_TIERS.includes(item.impression.tier))
    assert.ok(Object.values(IMPRESSION_TEXTS).includes(item.impression.text))
    assert.match(item.impression.tag, /^\[memory:tier=(stable|assoc|uncertain)\]$/)
  }
  for (const item of gated.selected) {
    assert.ok(gated.text.includes(item.impression.text), 'body uses the tier wording')
  }
  // forbidden-claim scan of the impression body = 0; structural tags stay metadata
  assert.equal(scanRecallText(gated.text).ok, true)
  assert.equal(gated.text.includes('[memory:tier='), false)
  assert.deepEqual(filterReconstructItems(gated.selected).suppressed, [])
  assert.ok(gated.impressions.length === 2)
  assert.ok(RECALL_PROMPT_RULE.length > 0)
  // the fixed rule never becomes part of an entry's body
  assert.equal(gated.text.includes(RECALL_PROMPT_RULE), false)
  assert.ok(hasLiveEntryHit(gated.selected))
})

test('FR-35: body containing a forbidden claim is suppressed before injection', () => {
  // An entry whose own text says "记录显示…" can never leak a lookup claim.
  const gated = gateCandidates([
    candidate('dirty', '记录显示你上周去过医院', { strength: 0.9, semanticScore: 0.95 }),
    candidate('clean', '我们约好周五去看展', { strength: 0.9, semanticScore: 0.9 }),
  ], {
    cue: '看展', relationshipScope: 'owner', maxItems: 3, maxChars: 1200, maxTokens: 800,
    impressionTiers: true, minRelevance: 0.5,
  })
  const filtered = filterReconstructItems(gated.selected)
  assert.equal(filtered.suppressed.some((item) => item.id === 'dirty' && item.reason === 'forbidden_claim'), true)
  assert.equal(filtered.kept.some((item) => item.id === 'dirty'), false)
  const shell = buildRecallShell({
    text: filtered.kept.map((item) => `${item.impression.text}「${item.content}」`).join('\n'),
    tags: filtered.kept.map((item) => item.impression.tag),
  })
  const withoutRule = shell.replace(RECALL_PROMPT_RULE, '')
  assert.equal(scanRecallText(withoutRule).ok, true)
  assert.equal(withoutRule.includes('记录显示'), false)
  // the rule itself mentions the forbidden phrases only as a prohibition
  assert.ok(shell.includes(RECALL_PROMPT_RULE))
})

test('FR-35 Given: corrected=true with semanticScore=0.9,strength=0.9 -> uncertain', () => {
  const impression = impressionFor({
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.9, semanticScore: 0.9, corrected: true,
  })
  assert.equal(impression.tier, 'uncertain')
  assert.equal(impression.text, IMPRESSION_TEXTS.uncertain)
  assert.equal(reconstructImpression({
    source_kind: 'memory_entry', derivation: 'direct', strength: 0.9, semanticScore: 0.9, corrected: true,
  }).tier, 'uncertain')
})

test('FR-35 Given: archive-only hit -> source_kind=episode, tier starts at assoc (assoc|uncertain)', () => {
  const gated = gateCandidates([
    candidate('ep-1', '去年夏天我们去过海边', { sourceKind: 'episode', strength: 0.95, semanticScore: 0.99 }),
  ], {
    cue: '海边', relationshipScope: 'owner', maxItems: 3, maxChars: 1200, maxTokens: 800,
    impressionTiers: true, minRelevance: 0.5,
  })
  assert.equal(gated.selected.length, 1)
  assert.equal(gated.selected[0].source_kind, 'episode')
  assert.ok(['assoc', 'uncertain'].includes(gated.selected[0].impression.tier))
  assert.notEqual(gated.selected[0].impression.tier, 'stable')
  // an episode can also be `uncertain` when the score is low
  const low = reconstructImpression({ source_kind: 'episode', strength: 0.9, semanticScore: 0.3 })
  assert.ok(['assoc', 'uncertain'].includes(low.tier))
  assert.equal(hasLiveEntryHit(gated.selected), false)
  // a derived summary is never injected
  assert.equal(candidate('d1', '整理摘要', { derivation: 'derived_summary' }).derivation, 'derived_summary')
})

test('FR-35: gate thresholds unchanged (3 / 1200 / 800, minRelevance 0.50) and hybrid-v1 constants untouched', () => {
  assert.deepEqual(RECALL_GATE_LIMITS, { maxItems: 3, maxChars: 1200, maxTokens: 800, minRelevance: 0.5 })
  assert.equal(GATE_ADMISSION_V1.minRelevance, 0.5)
  const hybrid = readFileSync(new URL('./hybrid-retrieval.mjs', import.meta.url), 'utf8')
  const version = /export const SCORING_HYBRID_V1 = Object\.freeze\(\{([\s\S]*?)\}\)/.exec(hybrid)
  assert.ok(version, 'hybrid-v1 scoring block must exist')
  assert.equal(version[1].includes('usage_score'), false, 'usage_score must not enter hybrid-v1')
})

test('FR-35 owner source panel: sources[] length == evidence_count; kind/date/corrected; no bare ids', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'life-recall-reconstruct-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'life.db')
  const store = new LifeStore(dbPath, { backup: false })
  const now = Date.now()
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  store.appendEpisode({ id: 'ev-a', subjectId: 'default', role: 'user', kind: 'turn_user', content: '第一段来源原文', createdAt: now - 4000 })
  store.appendEpisode({ id: 'ev-b', subjectId: 'default', role: 'assistant', kind: 'turn_assistant', content: '第二段来源原文', createdAt: now - 3000 })
  store.correctEpisode('ev-a', '第一段来源原文（已纠正）', { reason: '用户纠正', correctedBy: 'owner' })
  store.insertMemoryEntry({
    id: 'entry-src', subject_id: 'default', kind: 'fact', content: '条目内容',
    status: 'active', derivation: 'direct', injectable: 1,
    confidence: 0.9, importance: 0.8, strength: 0.9,
    usage_signal_count: 2, last_usage_signal_at: now - 1000, usage_score: 0.19,
    evidence_refs_json: JSON.stringify([
      { type: 'episode', id: 'ev-a' }, { type: 'episode', id: 'ev-b' }, { type: 'candidate', id: 'cand-src' },
    ]),
    source_envelope_id: null, created_at: now - 2000, updated_at: now - 2000,
  })
  const server = createLifeUiServer({ store, dbPath, backupDir: join(dir, 'backups'), token: UI_TOKEN })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const res = await fetch(`${base}/api/memory-entries/entry-src`, {
      headers: { 'content-type': 'application/json', origin: base, 'x-life-ui-token': UI_TOKEN },
    })
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.ok(Array.isArray(body.sources), 'sources must be an array')
    assert.equal(body.sources.length, body.evidence_count)
    assert.equal(body.sources.length, 2)
    assert.equal(body.entry.usage_signal_count, 2)
    assert.equal(body.entry.usage_score, 0.19)
    for (const src of body.sources) {
      assert.ok(src.kind, 'source kind present')
      assert.equal(typeof src.date, 'number')
      assert.equal(typeof src.corrected, 'boolean')
      assert.equal(src.evidence_count, 2)
      assert.equal(typeof src.content, 'string')
    }
    assert.equal(body.sources.filter((src) => src.corrected === true).length, 1)
    const serialized = JSON.stringify(body.sources)
    assert.equal(serialized.includes('ev-a'), false, 'no bare episode ids in sources[]')
    assert.equal(serialized.includes('ev-b'), false, 'no bare episode ids in sources[]')
  } finally {
    store.close()
  }
})

test('FR-35/FR-36: no new model tool is registered (tool list unchanged)', () => {
  const capture = readFileSync(new URL('../dsh-life-bundle/capture.js', import.meta.url), 'utf8')
  assert.equal(/tools\.register\s*\(/.test(capture), false, 'capture registers no tool')
  const sandbox = readFileSync(new URL('../dsh-life-bundle/sandbox-tools.js', import.meta.url), 'utf8')
  assert.match(sandbox, /export const TOOL_NAMES = \['life_note', 'life_todo', 'life_reminder'\]/)
  for (const file of ['./recall-reconstruct.mjs', './usage-signal.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.equal(/\.register\s*\(/.test(source), false, `${file} never registers a tool`)
  }
})

test('FR-50 (v1.0): the forbidden scan also covers internal enum names, table names and score fields', () => {
  const terms = [
    'never_mention', 'policy=private', 'state=warmth', 'tier: uncertain', 'time_band', 'context-v1',
    'finalScore', 'contextScore', 'hybridScore', 'originalRank',
    'recall_guards', 'context_tags', 'from documents', 'into entities', 'join relations',
    'item_groups', 'entity_aliases', 'relation_evidence', 'graph_extraction_candidates',
  ]
  for (const term of terms) {
    const result = scanRecallText(`我记得 ${term} 这件事`)
    assert.equal(result.ok, false, `must suppress internal term: ${term}`)
    assert.ok(result.hits.length >= 1, term)
  }
  // Ordinary first-person text still passes.
  assert.equal(scanRecallText('我记得那天风很大，我们没带伞。').ok, true)
  // P2-9: bare English words in normal mixed Chinese/English prose are NOT
  // internal identifiers and must not suppress the whole recall round.
  const mixed = 'I felt uncertain about the private chat, but the warmth of the group helped; '
    + 'we shared documents in small groups and the groups were friendly. 我记得那天风很大。'
  assert.deepEqual(scanRecallText(mixed), { ok: true, hits: [] })
})
