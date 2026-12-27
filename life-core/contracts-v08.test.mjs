import test from 'node:test'
import assert from 'node:assert/strict'
import { contentHash } from './text-index.mjs'
import {
  CONTRACT_IDS, ContractViolationError, assertContract, dedupeCandidateIds, dedupeEpisodeIds,
  evidenceSummary, normalizeEvidenceRef, normalizeEvidenceRefs, preimageSha256, validateEmbeddingMeta,
  validateEmbeddingPair, validateEmbeddingRecord, validateMemoryEntry, validateRecallTraceV3,
  validateSleepConsolidationReceipt, validateSleepPreimage,
} from './contracts-v08.mjs'

/* ------------------------------ builders ------------------------------ */

function memoryEntry(overrides = {}) {
  const content = overrides.content ?? '我喜欢在傍晚散步'
  return {
    id: 'entry-1', subject_id: 's1', kind: 'preference', content,
    content_hash: contentHash(content), status: 'active', tier: 'standard',
    derivation: 'direct', injectable: 1, confidence: 0.8, importance: 0.6, strength: 0.9,
    recall_count: 0, unique_query_count: 0, last_recalled_at: null,
    evidence_refs_json: JSON.stringify([{ type: 'candidate', id: 'c1' }, { type: 'episode', id: 'ep1' }]),
    source_envelope_id: 'env-1', supersedes_json: '[]', superseded_by: null, merged_into: null,
    valid_from: 1000, valid_to: null, version: 1, created_at: 1000, updated_at: 2000,
    ...overrides,
  }
}

function receipt(overrides = {}) {
  return {
    run_id: 'run-1', run_key: 's1:2026-12-24:nightly', subject_id: 's1', epoch: 1,
    status: 'succeeded', window_start: 1000, window_end: 2000,
    cursor_json: '{"candidates":"c2"}', watermark_before: 100, watermark_after: 120,
    old_ids_json: '["e1","e2"]', new_ids_json: '["e3"]',
    model_attempts_json: '[{"calls":1,"result":"ok"}]', conflicts_json: '[]',
    phases_json: '{}', input_json: '{}', gates_json: '{}', decisions_json: '{}',
    rejected_json: '{"by_reason":{"insufficient_independent_evidence":1}}',
    preimage_id: 'pre-1', before_count: 2, after_count: 3, loss_fraction: 0,
    fallback_used: 0, lease_epoch: 3, budget_json: '{}', started_at: 1000, finished_at: 1500, error: null,
    ...overrides,
  }
}

function unitVector(dim = 4) {
  const buffer = Buffer.alloc(dim * 4)
  const value = 1 / Math.sqrt(dim)
  for (let index = 0; index < dim; index += 1) buffer.writeFloatLE(value, index * 4)
  return buffer
}

function embeddingRecord(overrides = {}) {
  return {
    owner_type: 'memory_entry', owner_id: 'entry-1', model: 'bge-small-zh-v1.5', dim: 4,
    normalize: 1, content_hash: contentHash('我喜欢在傍晚散步'), vector: unitVector(4), created_at: 1000,
    ...overrides,
  }
}

function embeddingMeta(overrides = {}) {
  return {
    id: 1, model_id: 'bge-small-zh-v1.5', dim: 4, metric: 'cosine', normalize: 1,
    status: 'ready', total_rows: 10, embedded_rows: 10, last_error: null, updated_at: 1000,
    ...overrides,
  }
}

function preimage(overrides = {}) {
  const snapshotJson = JSON.stringify([
    { id: 'e1', content: '旧条目一', version: 2 },
    { id: 'e2', content: '旧条目二', version: 1 },
  ])
  return {
    id: 'pre-1', subject_id: 's1', run_id: 'run-1', scope: 'sleep',
    old_ids_json: '["e1","e2"]', new_ids_json: '["e3"]',
    versions_json: '{"e1":2,"e2":1}', watermark_json: '{"ts":100}', cursor_json: '{}',
    snapshot_json: snapshotJson, entry_count: 2, sha256: preimageSha256(snapshotJson),
    created_at: 1000, expires_at: 1000 + 30 * 24 * 3600 * 1000,
    ...overrides,
  }
}

function traceV3(overrides = {}) {
  return {
    traceVersion: 3,
    id: 'recall:sess-1:t1', sessionId: 'sess-1', turnId: 't1', subjectId: 's1',
    cue: { summary: '我喜欢在傍晚散步', hash: contentHash('我喜欢在傍晚散步') },
    routes: { fts: true, vector: false, exact: false },
    hits: { fts: ['entry-1'], vector: [] },
    scores: { relNorm: 0.9, recency: 0.5, importance: 0.6, trust: 1, hybridScore: 0.8, hybridVersion: 'hybrid-v1' },
    source_kind: 'memory_entry', degrade: null,
    gate: { thresholds: { minScore: 0.35 }, reasons: [], relevance: 1 },
    impression: { tier: 'stable', label: '稳定记得' },
    turn_key: 'sess-1:turn-1:1',
    checked: [{ id: 'entry-1' }], selected: [{ id: 'entry-1' }], suppressed: [],
    injected: [{ id: 'entry-1' }], referenced: [], used: [],
    ...overrides,
  }
}

/* --------------------------------- C-11 --------------------------------- */

test('C-11 MemoryEntry：合法 direct 条目通过；字段/边界/拒绝路径', () => {
  const ok = validateMemoryEntry(memoryEntry())
  assert.equal(ok.ok, true, ok.errors.join('; '))
  assert.equal(ok.contract, CONTRACT_IDS.MEMORY_ENTRY)

  const invalid = [
    ['kind 不在白名单', memoryEntry({ kind: 'promise' }), 'kind'],
    ['status 非法', memoryEntry({ status: 'deleted' }), 'status'],
    ['tier 非法', memoryEntry({ tier: 'gold' }), 'tier'],
    ['derivation 非法', memoryEntry({ derivation: 'summary' }), 'derivation'],
    ['injectable 非 0/1', memoryEntry({ injectable: 2 }), 'injectable'],
    ['content_hash 不符', memoryEntry({ content_hash: 'a'.repeat(64) }), 'content_hash'],
    ['content_hash 非 hex', memoryEntry({ content_hash: 'xyz' }), 'content_hash'],
    ['confidence 越界', memoryEntry({ confidence: 1.2 }), 'confidence'],
    ['importance 负数', memoryEntry({ importance: -0.1 }), 'importance'],
    ['strength 越界', memoryEntry({ strength: 1.01 }), 'strength'],
    ['version 必须 >=1', memoryEntry({ version: 0 }), 'version'],
    ['updated_at < created_at', memoryEntry({ updated_at: 999 }), 'updated_at'],
    ['valid_to < valid_from', memoryEntry({ valid_from: 2000, valid_to: 1000 }), 'valid_to'],
    ['缺 subject_id', memoryEntry({ subject_id: '' }), 'subject_id'],
    ['evidence_refs 非 JSON', memoryEntry({ evidence_refs_json: 'not-json' }), 'evidence_refs_json'],
  ]
  for (const [name, row, needle] of invalid) {
    const result = validateMemoryEntry(row)
    assert.equal(result.ok, false, `${name} 应被拒`)
    assert.ok(result.errors.some((error) => error.includes(needle)), `${name}: ${result.errors.join('; ')}`)
  }
})

test('C-11：derived_summary 强制 injectable=0 且需 ≥2 个独立 episode；direct 需候选证据', () => {
  const base = memoryEntry({ kind: 'episode_summary', derivation: 'direct' })
  assert.equal(validateMemoryEntry(base).ok, true, validateMemoryEntry(base).errors.join('; '))

  const derived1 = memoryEntry({
    kind: 'episode_summary', derivation: 'derived_summary', injectable: 0,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep1' }]),
  })
  const r1 = validateMemoryEntry(derived1)
  assert.equal(r1.ok, false)
  assert.ok(r1.errors.some((error) => error.includes('at least 2 distinct episodes')))

  const derived2 = memoryEntry({
    kind: 'episode_summary', derivation: 'derived_summary', injectable: 0,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep1' }, { type: 'episode', id: 'ep2' }]),
  })
  assert.equal(validateMemoryEntry(derived2).ok, true, validateMemoryEntry(derived2).errors.join('; '))

  // 同一条 episode 的两个候选只算 1 个独立 episode。
  const sameEpisode = memoryEntry({
    kind: 'episode_summary', derivation: 'derived_summary', injectable: 0,
    evidence_refs_json: JSON.stringify([{ type: 'candidate', id: 'c1' }, { type: 'candidate', id: 'c2' }, { type: 'episode', id: 'ep1' }]),
  })
  assert.equal(validateMemoryEntry(sameEpisode).ok, false, '同 episode 双候选不能冒充两个来源')

  const derivedInjectable = memoryEntry({
    kind: 'episode_summary', derivation: 'derived_summary', injectable: 1,
    evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep1' }, { type: 'episode', id: 'ep2' }]),
  })
  assert.equal(validateMemoryEntry(derivedInjectable).ok, false)
  assert.ok(validateMemoryEntry(derivedInjectable).errors.some((error) => error.includes('injectable=0')))

  const noCandidate = memoryEntry({ evidence_refs_json: JSON.stringify([{ type: 'episode', id: 'ep1' }]) })
  assert.equal(validateMemoryEntry(noCandidate).ok, false)
  assert.ok(validateMemoryEntry(noCandidate).errors.some((error) => error.includes('candidate evidence')))

  const noEpisode = memoryEntry({ evidence_refs_json: JSON.stringify([{ type: 'candidate', id: 'c1' }]) })
  assert.equal(validateMemoryEntry(noEpisode).ok, false)
  assert.ok(validateMemoryEntry(noEpisode).errors.some((error) => error.includes('at least one distinct episode')))
})

test('C-11：superseded/merged 反查字段与证据去重计数', () => {
  const superseded = memoryEntry({ status: 'superseded' })
  assert.equal(validateMemoryEntry(superseded).ok, false, 'superseded 必须带 superseded_by')
  const withBy = memoryEntry({ status: 'superseded', superseded_by: 'entry-2' })
  assert.equal(validateMemoryEntry(withBy).ok, true, validateMemoryEntry(withBy).errors.join('; '))
  const merged = memoryEntry({ status: 'merged' })
  assert.equal(validateMemoryEntry(merged).ok, false, 'merged 必须带 merged_into')
  assert.equal(validateMemoryEntry(memoryEntry({ status: 'merged', merged_into: 'entry-3' })).ok, true)

  const summary = evidenceSummary([
    'ep1', { type: 'episode', id: 'ep1' }, { episode_id: 'ep2' }, { candidate_id: 'c1' },
    'candidate:c2', { kind: 'episode', id: 'ep3' },
  ])
  assert.deepEqual(summary.episodeIds, ['ep1', 'ep2', 'ep3'])
  assert.deepEqual(summary.candidateIds, ['c1', 'c2'])
  assert.equal(summary.evidenceCount, 3)
  assert.equal(dedupeEpisodeIds(['ep1', 'ep1', 'ep2']).length, 2)
  assert.equal(dedupeCandidateIds([{ type: 'candidate', id: 'c1' }, { candidateId: 'c1' }]).length, 1)

  assert.deepEqual(normalizeEvidenceRef('episode:ep9'), { type: 'episode', id: 'ep9' })
  assert.deepEqual(normalizeEvidenceRef({ candidateId: 'c9' }), { type: 'candidate', id: 'c9' })
  assert.deepEqual(normalizeEvidenceRefs('not-json'), [])
})

/* --------------------------------- C-12 --------------------------------- */

test('C-12 SleepConsolidationReceipt：合法回执通过；状态/时间/损失/JSON 拒绝路径', () => {
  const ok = validateSleepConsolidationReceipt(receipt())
  assert.equal(ok.ok, true, ok.errors.join('; '))
  // 运行中回执不需要 finished_at/error；可选 proposed_merges_json 被接受。
  assert.equal(validateSleepConsolidationReceipt(receipt({ status: 'running', finished_at: null, error: null })).ok, true)
  assert.equal(validateSleepConsolidationReceipt(receipt({ proposed_merges_json: '[{"from":"a","to":"b"}]' })).ok, true)
  // 所有 skipped 状态也是终止态。
  for (const status of ['skipped_budget', 'skipped_notice', 'skipped_not_idle', 'fallback', 'aborted_lifecycle']) {
    assert.equal(validateSleepConsolidationReceipt(receipt({ status })).ok, true, status)
  }

  const invalid = [
    ['run_key 空', receipt({ run_key: '' }), 'run_key'],
    ['status 非法', receipt({ status: 'done' }), 'status'],
    ['window_end < window_start', receipt({ window_end: 500 }), 'window_end'],
    ['watermark 倒退', receipt({ watermark_before: 200, watermark_after: 100 }), 'watermark_after'],
    ['old_ids 重复', receipt({ old_ids_json: '["e1","e1"]' }), 'duplicates'],
    ['loss_fraction > 1', receipt({ loss_fraction: 1.5 }), 'loss_fraction'],
    ['fallback_used 非 0/1', receipt({ fallback_used: 2 }), 'fallback_used'],
    ['failed 缺 error', receipt({ status: 'failed', error: null }), 'error'],
    ['终止态缺 finished_at', receipt({ finished_at: null }), 'finished_at'],
    ['finished_at < started_at', receipt({ finished_at: 900 }), 'finished_at'],
    ['conflicts 项缺 id', receipt({ conflicts_json: '[{"version":2}]' }), 'conflicts_json'],
    ['attempts calls 负数', receipt({ model_attempts_json: '[{"calls":-1}]' }), 'calls'],
    ['rejected.by_reason 负数', receipt({ rejected_json: '{"by_reason":{"x":-1}}' }), 'by_reason'],
    ['cursor_json 非对象', receipt({ cursor_json: '[]' }), 'cursor_json'],
  ]
  for (const [name, row, needle] of invalid) {
    const result = validateSleepConsolidationReceipt(row)
    assert.equal(result.ok, false, `${name} 应被拒`)
    assert.ok(result.errors.some((error) => error.includes(needle)), `${name}: ${result.errors.join('; ')}`)
  }
})

/* --------------------------------- C-13 --------------------------------- */

test('C-13 EmbeddingRecord：BLOB 长度/归一化/NaN/全零/owner_type 拒绝路径', () => {
  const ok = validateEmbeddingRecord(embeddingRecord())
  assert.equal(ok.ok, true, ok.errors.join('; '))
  assert.equal(validateEmbeddingRecord(embeddingRecord({ vector: new Uint8Array(unitVector(4)) })).ok, true)

  const wrongLength = Buffer.alloc(4 * 3)
  wrongLength.writeFloatLE(1, 0)
  const nan = unitVector(4)
  nan.writeFloatLE(Number.NaN, 4)
  const zero = Buffer.alloc(4 * 4)
  const notNormalized = Buffer.alloc(4 * 4)
  notNormalized.writeFloatLE(2, 0)

  const invalid = [
    ['owner_type 非法', embeddingRecord({ owner_type: 'candidate' }), 'owner_type'],
    ['dim 非正', embeddingRecord({ dim: 0, vector: Buffer.alloc(0) }), 'dim'],
    ['BLOB 长度不符', embeddingRecord({ vector: wrongLength }), 'byte length'],
    ['向量含 NaN', embeddingRecord({ vector: nan }), 'NaN'],
    ['向量全零', embeddingRecord({ vector: zero }), 'all zeros'],
    ['normalize=1 未归一', embeddingRecord({ vector: notNormalized }), 'not L2-normalized'],
    ['非 BLOB', embeddingRecord({ vector: [0, 1, 0, 0] }), 'BLOB'],
    ['content_hash 非 hex', embeddingRecord({ content_hash: 'zz' }), 'content_hash'],
    ['normalize 非 0/1', embeddingRecord({ normalize: 2 }), 'normalize'],
  ]
  for (const [name, row, needle] of invalid) {
    const result = validateEmbeddingRecord(row)
    assert.equal(result.ok, false, `${name} 应被拒`)
    assert.ok(result.errors.some((error) => error.includes(needle)), `${name}: ${result.errors.join('; ')}`)
  }
})

test('C-13 EmbeddingMeta：单例/状态/计数边界；Pair 拒绝模型与维度混比', () => {
  const ok = validateEmbeddingMeta(embeddingMeta())
  assert.equal(ok.ok, true, ok.errors.join('; '))
  for (const status of ['ready', 'rebuild_required', 'rebuilding', 'disabled']) {
    assert.equal(validateEmbeddingMeta(embeddingMeta({ status, embedded_rows: status === 'ready' ? 10 : 0 })).ok, true, status)
  }
  const invalid = [
    ['id 非 1', embeddingMeta({ id: 2 }), 'id must be 1'],
    ['status 非法', embeddingMeta({ status: 'ok' }), 'status'],
    ['metric 非法', embeddingMeta({ metric: 'dot' }), 'metric'],
    ['embedded > total', embeddingMeta({ total_rows: 5, embedded_rows: 6 }), 'embedded_rows'],
    ['dim 非正', embeddingMeta({ dim: 0 }), 'dim'],
  ]
  for (const [name, row, needle] of invalid) {
    const result = validateEmbeddingMeta(row)
    assert.equal(result.ok, false, `${name} 应被拒`)
    assert.ok(result.errors.some((error) => error.includes(needle)), `${name}: ${result.errors.join('; ')}`)
  }

  assert.equal(validateEmbeddingPair(embeddingRecord(), embeddingMeta()).ok, true)
  const modelMismatch = validateEmbeddingPair(embeddingRecord({ model: 'other-model' }), embeddingMeta())
  assert.equal(modelMismatch.ok, false)
  assert.ok(modelMismatch.errors.some((error) => error.includes('model')))
  const dimMismatch = validateEmbeddingPair(embeddingRecord({ dim: 8, vector: unitVector(8) }), embeddingMeta())
  assert.equal(dimMismatch.ok, false)
  assert.ok(dimMismatch.errors.some((error) => error.includes('dim')))
})

/* --------------------------------- C-14 --------------------------------- */

test('C-14 SleepPreimage：sha256/行数/版本映射/快照覆盖与边界', () => {
  const ok = validateSleepPreimage(preimage())
  assert.equal(ok.ok, true, ok.errors.join('; '))

  const snapshot = JSON.parse(preimage().snapshot_json)
  const badSha = preimage({ sha256: '0'.repeat(64) })
  const badCount = preimage({ entry_count: 3 })
  const missingVersion = preimage({ versions_json: '{"e1":2}' })
  const missingSnapshotRow = preimage({
    old_ids_json: '["e1","e2","e9"]', versions_json: '{"e1":2,"e2":1,"e9":1}',
  })
  const badExpiry = preimage({ expires_at: 500 })
  const badSnapshot = preimage({ snapshot_json: 'not-json', sha256: preimageSha256('not-json') })
  const dupOld = preimage({ old_ids_json: '["e1","e1"]' })

  const invalid = [
    ['sha 不匹配', badSha, 'sha256 does not match'],
    ['sha 非 hex', preimage({ sha256: 'abc' }), 'sha256 must be'],
    ['entry_count 不符', badCount, 'entry_count'],
    ['versions 缺 old id', missingVersion, 'versions_json is missing old id'],
    ['快照缺 old id', missingSnapshotRow, 'snapshot_json is missing old ids'],
    ['expires_at < created_at', badExpiry, 'expires_at'],
    ['snapshot 非 JSON', badSnapshot, 'not valid JSON'],
    ['old_ids 重复', dupOld, 'duplicates'],
    ['versions 版本非正整数', preimage({ versions_json: '{"e1":0,"e2":1}' }), 'positive integer'],
  ]
  for (const [name, row, needle] of invalid) {
    const result = validateSleepPreimage(row)
    assert.equal(result.ok, false, `${name} 应被拒`)
    assert.ok(result.errors.some((error) => error.includes(needle)), `${name}: ${result.errors.join('; ')}`)
  }
  // 快照也可以是 { entries: [...] }。
  const wrapped = JSON.stringify({ entries: snapshot })
  assert.equal(validateSleepPreimage(preimage({ snapshot_json: wrapped, sha256: preimageSha256(wrapped) })).ok, true)
  // 到期时间可为 null（不限期）。
  assert.equal(validateSleepPreimage(preimage({ expires_at: null })).ok, true)
})

/* --------------------------------- C-15 --------------------------------- */

test('C-15 RecallTrace v3：合法 trace 通过；路由/分数/降级/印象/裸原文拒绝路径', () => {
  const ok = validateRecallTraceV3(traceV3())
  assert.equal(ok.ok, true, ok.errors.join('; '))
  // degrade 枚举与 null 都合法；source_kind 可缺省。
  assert.equal(validateRecallTraceV3(traceV3({ degrade: 'deadline' })).ok, true)
  assert.equal(validateRecallTraceV3(traceV3({ degrade: 'embed_unavailable' })).ok, true)
  assert.equal(validateRecallTraceV3(traceV3({ degrade: 'no_index' })).ok, true)
  assert.equal(validateRecallTraceV3(traceV3({ routes: { fts: true, vector: true, exact: false }, hits: { fts: ['a'], vector: ['b'] } })).ok, true)
  assert.equal(validateRecallTraceV3(traceV3({ hits: { fts: [{ id: 'entry-1', rank: 1 }], vector: [] } })).ok, true)

  const invalid = [
    ['traceVersion 2', traceV3({ traceVersion: 2 }), 'traceVersion'],
    ['routes 缺 exact', traceV3({ routes: { fts: true, vector: false } }), 'routes.exact'],
    ['routes 值类型错', traceV3({ routes: { fts: 'yes', vector: false, exact: false } }), 'routes.fts'],
    ['hits.vector 非数组', traceV3({ hits: { fts: [], vector: 'b' } }), 'hits.vector'],
    ['scores.relNorm 越界', traceV3({ scores: { ...traceV3().scores, relNorm: 1.2 } }), 'relNorm'],
    ['scores.hybridVersion 非法', traceV3({ scores: { ...traceV3().scores, hybridVersion: 'v1' } }), 'hybridVersion'],
    ['缺失 scores.trust', traceV3({ scores: { relNorm: 0.5, recency: 0.5, importance: 0.5, hybridScore: 0.5, hybridVersion: 'hybrid-v1' } }), 'scores.trust'],
    ['source_kind 非法', traceV3({ source_kind: 'candidate' }), 'source_kind'],
    ['degrade 非法', traceV3({ degrade: 'timeout' }), 'degrade'],
    ['impression tier 非法', traceV3({ impression: { tier: 'certain', label: 'x' } }), 'impression.tier'],
    ['impression label 缺失', traceV3({ impression: { tier: 'stable' } }), 'impression.label'],
    ['turn_key 缺失', traceV3({ turn_key: '' }), 'turn_key'],
    ['selected 项缺 id', traceV3({ selected: [{}] }), 'selected[0]'],
    ['嵌入裸原文', traceV3({ cue: { summary: '原'.repeat(501) } }), 'raw content'],
  ]
  for (const [name, row, needle] of invalid) {
    const result = validateRecallTraceV3(row)
    assert.equal(result.ok, false, `${name} 应被拒`)
    assert.ok(result.errors.some((error) => error.includes(needle)), `${name}: ${result.errors.join('; ')}`)
  }
})

test('assertContract：非法输入抛 ContractViolationError（带 contract 与 errors）', () => {
  assert.throws(() => assertContract('C-11', memoryEntry({ kind: 'nope' })), (error) => {
    assert.ok(error instanceof ContractViolationError)
    assert.equal(error.code, 'CONTRACT_VIOLATION')
    assert.equal(error.contract, 'C-11')
    assert.ok(error.errors.length > 0)
    return true
  })
  assert.equal(assertContract('C-13.meta', embeddingMeta()).id, 1)
  assert.throws(() => assertContract('C-99', {}), /unknown contract/)
})
