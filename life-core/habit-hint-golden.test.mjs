/**
 * v2.1.0 FR-64 §6.3 golden: hints switch ON vs OFF on the same snapshot and
 * the same cue leaves the recall chain byte-identical — recall hits, context
 * scoring, gate candidate pool, injection payload, recall trace rows and
 * context_tags; and the chain makes 0 model calls. The hint selector itself is
 * real (ON really yields a workspace hint item), so the equality is not vacuous.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LifeStore } from './index.mjs'
import { LifeCore, DeterministicModel } from './core.mjs'
import { createEnvelope, gateCandidates } from './trust-gate.mjs'
import { buildContextQuery, buildContextVocab, applyContextRanking } from './context.mjs'
import { writeUiSettings } from './observability.mjs'
import { assembleWorkspace } from './process-workspace.mjs'

const NOW = new Date(2026, 11, 25, 12, 0, 0).getTime()
const CUE = '咖啡'

function seed(store) {
  store.addSubject('default', 'test')
  store.ensureLifecycle('default')
  const contents = [
    '早上喝咖啡之后去散步，感觉很好',
    '咖啡时间到了，照例去散步',
    '下午的咖啡也要配散步',
    '咖啡相关记录补充',
  ]
  contents.forEach((content, i) => {
    store.appendEpisode({
      id: `e${i + 1}`, subjectId: 'default', sessionId: 's1', turnId: 't1',
      kind: 'message', role: 'user', content, createdAt: NOW - 5000 + i,
    })
  })
  // FR-64 qualifying habit (would yield a hint when hints are on).
  store.db.prepare(`INSERT INTO habit_patterns
    (id, subject_id, cue, action, result, strength, use_count, success_count, failure_count,
     corrected_count, last_outcome, last_outcome_at, last_used_at, updated_at, created_at)
    VALUES ('habit-h1', 'default', ?, ?, ?, 0.85, 5, 3, 0, 0, 'success', ?, ?, ?, ?)`).run(
    '咖啡', '散步',
    JSON.stringify({
      v: 1, paramsVersion: 'habit-v2', paramsHash: 'h', context: { time_band: 'morning' },
      evidenceRefs: ['episode:e1', 'episode:e2', 'episode:e3'], evidenceState: 'active', guardTouched: false,
    }),
    NOW - 2000, NOW - 1000, NOW - 1000, NOW - 10_000)
  store.upsertContextTag({ subjectId: 'default', ownerKind: 'episode', ownerId: 'e1', dim: 'topic', value: '咖啡', now: NOW })
  store.upsertContextTag({ subjectId: 'default', ownerKind: 'episode', ownerId: 'e2', dim: 'scene', value: '咖啡', now: NOW })
  store.upsertContextTag({ subjectId: 'default', ownerKind: 'episode', ownerId: 'e3', dim: 'entity', value: '咖啡', now: NOW })
}

function countingModel() {
  const calls = { n: 0 }
  const model = new Proxy(DeterministicModel, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args) => { calls.n += 1; return value.apply(target, args) }
    },
  })
  return { model, calls }
}

/** The recall chain: core.recall → context ranking → gate/injection → traces. */
function runChain({ store, model, dir }) {
  void dir
  const core = new LifeCore(store, model, { now: () => NOW })
  const hits = core.recall(CUE, { sessionId: 's1', turnId: 't1', budget: 5, candidateLimit: 20 })
  const contextTags = store.db.prepare('SELECT * FROM context_tags WHERE subject_id = ? ORDER BY id').all('default')
  const tagsByOwner = new Map()
  for (const row of contextTags) {
    if (row.state !== 'active') continue
    if (!tagsByOwner.has(row.owner_id)) tagsByOwner.set(row.owner_id, [])
    tagsByOwner.get(row.owner_id).push({ dim: row.dim, value: row.value, state: row.state, confidence: row.confidence })
  }
  const query = buildContextQuery({
    cue: CUE, now: NOW, tz: 'Asia/Shanghai',
    vocab: buildContextVocab([{ dim: 'topic', value: CUE, aliases: [] }]),
  })
  const candidates = hits.map((hit) => ({
    id: hit.id,
    content: hit.content,
    source_kind: hit.source_kind,
    exact: hit.exact === true,
    semanticScore: hit.semanticScore,
    confidence: 0.9,
    hybridScore: hit.hybridScore ?? hit.score ?? 0.5,
    envelope: createEnvelope({
      id: `recall:${hit.id}`, content_ref: hit.id, content: hit.content,
      origin_type: 'user_direct', trust_level: hit.source_kind === 'episode' ? 'trusted_user' : 'derived',
      sensitivity: 'normal', scope: 'local', relationship_scope: 'owner',
    }, { now: NOW }),
  }))
  const ranked = applyContextRanking({ candidates, query, tagsByOwner })
  const gated = gateCandidates(ranked.candidates, {
    cue: CUE, scope: 'local', relationshipScope: 'owner', now: NOW,
    maxItems: 3, maxChars: 1200, maxTokens: 800, impressionTiers: true, minRelevance: 0.5, preserveOrder: true,
  })
  const traces = store.db.prepare('SELECT * FROM recall_traces ORDER BY id').all()
  return JSON.stringify({
    hits,
    candidates: ranked.candidates,
    injectionText: gated.text,
    selectedIds: gated.selectedIds,
    selected: gated.selected,
    rejected: gated.rejected,
    budget: gated.budget,
    traces,
    contextTags,
  })
}

test('golden: hints on vs off — recall hits, context scores, injection payload, trace rows and context_tags are byte-identical with 0 model calls', (t) => {
  // One seeded snapshot, copied byte-for-byte for each mode (same rows, same
  // tag ids and timestamps) so only the hints switch can differ.
  const baseDir = mkdtempSync(join(tmpdir(), 'life-hint-golden-seed-'))
  t.after(() => rmSync(baseDir, { recursive: true, force: true }))
  const seedStore = new LifeStore(join(baseDir, 'seed.db'), { backup: false })
  seed(seedStore)
  const snapshotPath = join(baseDir, 'snapshot.db')
  seedStore.db.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`)
  seedStore.close()

  const payloads = {}
  for (const mode of ['off', 'on']) {
    const dir = mkdtempSync(join(tmpdir(), `life-hint-golden-${mode}-`))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    copyFileSync(snapshotPath, join(dir, 'life.db'))
    const store = new LifeStore(join(dir, 'life.db'), { backup: false })
    t.after(() => { try { store.close() } catch {} })
    writeUiSettings(dir, {
      workspace: { enabled: true },
      hints: { enabled: mode === 'on', noticeSeenAt: NOW },
    })
    // The switch is real: hints ON yields a workspace hint item, OFF yields none.
    const workspace = assembleWorkspace({ store, root: dir, subjectId: 'default', now: NOW })
    assert.equal(workspace.items.some((item) => item.kind === 'hint'), mode === 'on', `hint item presence (${mode})`)
    const { model, calls } = countingModel()
    payloads[mode] = runChain({ store, model, dir })
    assert.equal(calls.n, 0, `no model call in the recall chain (${mode})`)
  }
  assert.equal(payloads.on, payloads.off, 'hints on/off: recall/context/injection/trace/tags bytes must be identical')
  const parsed = JSON.parse(payloads.on)
  assert.ok(parsed.hits.length >= 2, 'recall returned hits (golden is not vacuous)')
  assert.ok(parsed.injectionText.length > 0, 'injection text is non-empty')
  assert.equal(payloads.on.includes('倾向提示'), false, 'a hint never leaks into recall/context/injection')
})
