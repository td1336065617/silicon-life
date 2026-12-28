/**
 * process-privacy.mjs — v0.9 batch 6 (FR-39; NFR-16; NFR-17).
 *
 * Owner-facing privacy controls for sensitive inferences:
 *   - "clear everything" (`purgeInferences`): C-08 binding -> tombstone ->
 *     single transaction clearing the inference tables for one subject,
 *     blanking relationship summaries (the version row and audit stay, but
 *     old summary/layer text in state_versions diffs is replaced by a clear
 *     marker) and removing slow/mid/fast self-state layers (narrative stays);
 *   - single-row deletes (`deleteRelationship`, `deleteEvidence`,
 *     `deleteAffect`), each C-08 bound, tombstoned first, then committed;
 *   - read-only status for the settings card (`inferenceStatus`).
 *
 * Inference rows never carry raw conversation text here; only counts, ids and
 * opaque handles leave this module. No model call, no network.
 */
import { assertDeleteAuthorization } from './delete-inventory.mjs'
import { Ledger } from './ledger.mjs'
import { PROCESS_NAMES, readProcessSwitches, readProcessesNoticeSeen, processEnabled } from './process-runner.mjs'
import { PROCESSES, registryEntry } from './process-registry.mjs'
import { readHabitSwitch } from './habit-switch.mjs'
import {
  resolveEvidenceHandle,
  resolveRelationshipHandle,
  recomputeRelationshipEvidence,
} from './relationship-service.mjs'
import { createHash } from 'node:crypto'

export const INFERENCE_TABLES = Object.freeze([
  'process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence', 'habit_patterns',
])

export const INFERENCE_SELF_STATE_LAYERS = Object.freeze(['slow', 'mid', 'fast'])

/** Marker that replaces inference text removed by a purge. */
export const PURGED_TEXT_MARKER = '[已清除]'

const DIFF_TEXT_KEYS = new Set([
  'summary', 'text', 'content', 'cause_summary', 'phrase', 'selfState', 'before', 'after',
  'before_text', 'after_text', 'previous_text',
])

function redactDiffText(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null
  if (typeof value === 'string') return value
  if (typeof value !== 'object') return value
  if (depth >= 8) return null
  if (Array.isArray(value)) return value.map((item) => redactDiffText(item, depth + 1))
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (DIFF_TEXT_KEYS.has(key) && typeof item === 'string' && item.length > 0) out[key] = PURGED_TEXT_MARKER
    else out[key] = redactDiffText(item, depth + 1)
  }
  return out
}

/** Replace old inference text in already-written state_versions diffs. Rows stay. */
function redactStateVersionDiffs(db, subjectId) {
  let redacted = 0
  let rows = []
  try {
    rows = db.prepare(`SELECT id, diff_json FROM state_versions WHERE subject_id = ?
      AND entity_type IN ('relationship', 'self_state')`).all(subjectId)
  } catch { return 0 }
  for (const row of rows) {
    let parsed
    try { parsed = JSON.parse(typeof row.diff_json === 'string' && row.diff_json.length > 0 ? row.diff_json : '{}') } catch { continue }
    if (!parsed || typeof parsed !== 'object') continue
    const next = JSON.stringify(redactDiffText(parsed))
    if (next !== row.diff_json) {
      db.prepare('UPDATE state_versions SET diff_json = ? WHERE id = ?').run(next, row.id)
      redacted += 1
    }
  }
  return redacted
}

/**
 * Sensitive-category / diagnosis vocabulary. Inference texts (affect cause
 * summaries, relationship summaries, layered self-state text) must scan clean
 * against this list: the product records situations and evidence, never
 * health, sexuality, religion, politics, minors or diagnostic labels.
 */
export const INFERENCE_SENSITIVE_TERMS = Object.freeze([
  '诊断', '确诊', '病症', '疾病', '患病', '抑郁', '抑郁症', '焦虑症', '躁郁', '双相',
  '精神病', '精神分裂', '人格障碍', '自闭症', '多动症', 'ADHD', 'PTSD', '创伤后应激',
  '性取向', '同性恋', '异性恋', '双性恋', '变性', '性行为', '性侵', '性骚扰',
  '宗教', '信仰', '教徒', '基督教', '佛教', '伊斯兰教', '犹太教',
  '政治', '党派', '党员', '投票', '选举', '政见',
  '未成年', '儿童', '幼童', '小学生', '中学生',
])

/** Returns the sensitive terms found in `text` (empty array means clean). */
export function inferenceTermsFound(text) {
  const value = String(text ?? '')
  if (value.length === 0) return []
  return INFERENCE_SENSITIVE_TERMS.filter((term) => value.includes(term))
}

function dbOf(store) {
  const db = store?.db
  if (!db || typeof db.prepare !== 'function') throw new TypeError('process-privacy requires a LifeStore with .db')
  return db
}

function sha256(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex')
}

/** Opaque affect-marker handle for the UI (no bare row id on the read path). */
export function affectHandle(id) {
  return `afh_${sha256(id).slice(0, 16)}`
}

function parseArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string')
  if (typeof value !== 'string' || value.length === 0) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

function authBinding({ store, subjectId, authorization, now }) {
  const options = authorization && typeof authorization === 'object' && !Array.isArray(authorization)
    ? authorization
    : {}
  const dbPath = typeof options.dbPath === 'string' && options.dbPath.length > 0
    ? options.dbPath
    : (typeof store?.path === 'string' && store.path.length > 0 ? store.path : undefined)
  const bound = { ...options, subjectId, dbPath, now: () => now }
  return assertDeleteAuthorization(bound)
}

/**
 * Resolve the caller-supplied deletion ledger. Accepts either a live Ledger
 * (or anything with `.append`), or `{ledgerPath, hwmPath}`. A missing ledger
 * is refused: a delete without a durable tombstone must never happen.
 */
function openLedger(ledger) {
  if (ledger && typeof ledger.append === 'function') return { instance: ledger, owned: false }
  if (ledger && typeof ledger.ledgerPath === 'string' && ledger.ledgerPath.length > 0) {
    return { instance: new Ledger(ledger.ledgerPath, ledger.hwmPath ?? `${ledger.ledgerPath}.hwm`), owned: true }
  }
  throw Object.assign(new Error('process-privacy requires a deletion ledger (tombstone first)'), {
    code: 'PROCESS_PRIVACY_LEDGER_REQUIRED',
  })
}

function tombstoneEvent({ auth, subjectId, scope, targetRef, targets, now }) {
  const unique = [...new Set(targets.filter((entry) => typeof entry === 'string' && entry.length > 0))]
  return {
    kind: 'tombstone',
    scope,
    target_ref: targetRef,
    subject_id: subjectId,
    targets: unique,
    at: now,
    authority: 'owner',
    ...(auth.ref ? {
      authorization_ref: auth.ref,
      authorization_session_ref: auth.sessionRef,
      authorization_epoch: auth.epoch,
      authorization_source: auth.source,
    } : {}),
  }
}

function appendTombstone(ledger, event) {
  let opened = null
  try {
    opened = openLedger(ledger)
    const seq = opened.instance.append(JSON.stringify(event))
    return { seq, ledger: opened.instance, owned: opened.owned }
  } catch (error) {
    if (opened?.owned) { try { opened.instance.close() } catch {} }
    throw error
  }
}

function closeTombstone(handle) {
  if (handle?.owned) { try { handle.ledger.close() } catch {} }
}

function commitTransaction({ store, lease, key, fn }) {
  if (lease && typeof lease.commit === 'function') {
    const receipt = lease.commit(key, fn)
    return receipt && typeof receipt === 'object' && Object.hasOwn(receipt, 'result') ? receipt.result : receipt
  }
  return store.transaction(fn)
}

function authSummary(auth) {
  return {
    ref: auth?.ref ?? null,
    sessionRef: auth?.sessionRef ?? null,
    epoch: auth?.epoch ?? null,
    verified: auth?.verified === true,
    source: auth?.source ?? null,
  }
}

/* -------------------------------------------------------------------------- */
/* Clear everything (FR-39)                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Clear every inference row for one subject (C-08 bound; tombstone first).
 * Returns a text-free receipt. Nothing here resurrects later imports:
 * callers pass `purgeBefore` (the returned `purgeAt`) to `importSubject`.
 */
export function purgeInferences({
  store,
  subjectId = 'default',
  actor = 'owner',
  authorization = null,
  ledger = null,
  lease = null,
  now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const auth = authBinding({ store, subjectId, authorization, now })

  const relationshipRows = db.prepare('SELECT * FROM relationships WHERE subject_id = ?').all(subjectId)
  const evidenceRows = db.prepare('SELECT * FROM relationship_evidence WHERE subject_id = ?').all(subjectId)
  const affectRows = db.prepare('SELECT * FROM affect_markers WHERE subject_id = ?').all(subjectId)
  const habitRows = db.prepare('SELECT * FROM habit_patterns WHERE subject_id = ?').all(subjectId)
  const runRows = db.prepare('SELECT * FROM process_runs WHERE subject_id = ?').all(subjectId)
  const queueRows = db.prepare('SELECT * FROM process_queue WHERE subject_id = ?').all(subjectId)
  const stateRows = db.prepare('SELECT * FROM process_state WHERE subject_id = ?').all(subjectId)
  const layerRows = db.prepare(`SELECT * FROM self_state_versions
    WHERE subject_id = ? AND layer IN ('slow', 'mid', 'fast')`).all(subjectId)

  const targets = []
  for (const row of relationshipRows) {
    targets.push(row.id)
    if (typeof row.target === 'string' && row.target.length > 0) targets.push(row.target)
  }
  for (const row of evidenceRows) {
    targets.push(row.id, row.evidence_ref, row.source_key)
    if (typeof row.evidence_ref === 'string') targets.push(row.evidence_ref.split('#')[0])
  }
  for (const row of affectRows) {
    targets.push(row.id, ...parseArray(row.evidence_refs_json))
  }
  for (const row of habitRows) targets.push(row.id)
  for (const row of runRows) targets.push(row.id, row.run_key)
  for (const row of queueRows) targets.push(row.id, row.item_key)
  for (const row of stateRows) targets.push(`${row.process}:${row.subject_id}`)
  for (const row of layerRows) targets.push(row.id)

  const event = tombstoneEvent({
    auth, subjectId, scope: 'process_purge', targetRef: 'processes:purge', targets, now,
  })
  const tomb = appendTombstone(ledger, event)
  const counts = {
    relationships: 0, relationship_evidence: 0, affect_markers: 0, habit_patterns: 0,
    process_runs: 0, process_queue: 0, process_state: 0, self_state_layers: 0,
    state_versions_redacted: 0, context_process_tags: 0,
  }
  try {
    const result = commitTransaction({
      store, lease, key: `process-purge:${subjectId}:${now}`,
      fn: () => {
        counts.affect_markers = db.prepare('DELETE FROM affect_markers WHERE subject_id = ?').run(subjectId).changes
        counts.relationship_evidence = db.prepare('DELETE FROM relationship_evidence WHERE subject_id = ?').run(subjectId).changes
        counts.process_runs = db.prepare('DELETE FROM process_runs WHERE subject_id = ?').run(subjectId).changes
        counts.process_queue = db.prepare('DELETE FROM process_queue WHERE subject_id = ?').run(subjectId).changes
        counts.process_state = db.prepare('DELETE FROM process_state WHERE subject_id = ?').run(subjectId).changes
        counts.habit_patterns = db.prepare('DELETE FROM habit_patterns WHERE subject_id = ?').run(subjectId).changes
        // v1.0 batch 2 (FR-39/FR-44): inference purge also clears process tags
        // in the SAME transaction; clearing inference never revives them.
        try {
          counts.context_process_tags = db.prepare(
            "DELETE FROM context_tags WHERE subject_id = ? AND source = 'process'",
          ).run(subjectId).changes
        } catch { counts.context_process_tags = 0 }
        if (counts.context_process_tags > 0) {
          store.recordAudit(subjectId, 'context_tag_cleared', {
            source: 'process', count: counts.context_process_tags, by: actor, at: now,
          })
        }
        for (const row of relationshipRows) {
          const version = (Number(row.version) || 1) + 1
          store.appendStateVersion({
            subjectId, entityType: 'relationship', entityId: row.id,
            diff: {
              reason: 'processes_purge',
              before: {
                summary: PURGED_TEXT_MARKER, evidence_count: Number(row.evidence_count) || 0,
                review_needed: Number(row.review_needed) || 0, review_note: row.review_note ?? null,
                version: Number(row.version) || 1,
              },
              after: { summary: '', evidence_count: 0, review_needed: 0, review_note: '已清除', version },
              actor,
            },
            sourceRef: 'process_purge',
          })
          db.prepare(`UPDATE relationships SET summary = '', evidence_refs_json = '[]', evidence_count = 0,
            review_needed = 0, review_note = '已清除', version = ?, updated_at = ? WHERE id = ?`).run(version, now, row.id)
          counts.relationships += 1
        }
        for (const layer of INFERENCE_SELF_STATE_LAYERS) {
          for (const row of layerRows.filter((item) => item.layer === layer)) {
            store.appendStateVersion({
              subjectId, entityType: 'self_state', entityId: row.id,
              diff: {
                reason: 'processes_purge',
                before: { layer: row.layer, version: row.version, text: PURGED_TEXT_MARKER, source: row.source ?? null },
                after: null,
                actor,
              },
              sourceRef: 'process_purge',
            })
            db.prepare('DELETE FROM self_state_versions WHERE id = ?').run(row.id)
            counts.self_state_layers += 1
          }
        }
        // v0.9 audit fix: diffs written before this purge (relationship summary
        // changes, earlier purges) still carried the old inference text. Keep
        // the version rows and audit trail, replace the text with a marker.
        counts.state_versions_redacted = redactStateVersionDiffs(db, subjectId)
        store.recordAudit(subjectId, 'inferences_purged', { purge_at: now, counts, by: actor })
        return counts
      },
    })
    return {
      ok: true, purgeAt: now, counts: result ?? counts, tombstoneSeq: tomb.seq,
      authorization: authSummary(auth),
    }
  } finally {
    closeTombstone(tomb)
  }
}

/* -------------------------------------------------------------------------- */
/* Single-row deletes (C-08 + tombstone + receipt)                             */
/* -------------------------------------------------------------------------- */

/** Delete one relationship row and its evidence (C-08 bound). */
export function deleteRelationship({
  store, subjectId = 'default', id, actor = 'owner', authorization = null, ledger = null, lease = null, now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const auth = authBinding({ store, subjectId, authorization, now })
  if (typeof id !== 'string' || id.length === 0) {
    return { ok: false, reason: 'unknown_relationship', authorization: authSummary(auth) }
  }
  const rawId = resolveRelationshipHandle(store, subjectId, id) ?? id
  id = rawId
  const row = db.prepare('SELECT * FROM relationships WHERE id = ? AND subject_id = ?').get(id, subjectId)
  if (!row) return { ok: false, reason: 'unknown_relationship', authorization: authSummary(auth) }
  const evidenceRows = db.prepare('SELECT * FROM relationship_evidence WHERE relationship_id = ?').all(id)
  const targets = [row.id, row.target, ...evidenceRows.flatMap((item) => [
    item.id, item.evidence_ref, item.source_key,
    typeof item.evidence_ref === 'string' ? item.evidence_ref.split('#')[0] : null,
  ])].filter((entry) => typeof entry === 'string' && entry.length > 0)
  const tomb = appendTombstone(ledger, tombstoneEvent({
    auth, subjectId, scope: 'relationship_delete', targetRef: `relationship:${id}`, targets, now,
  }))
  try {
    const counts = commitTransaction({
      store, lease, key: `relationship-delete:${id}:${now}`,
      fn: () => {
        const evidence = db.prepare('DELETE FROM relationship_evidence WHERE relationship_id = ?').run(id).changes
        const relationship = db.prepare('DELETE FROM relationships WHERE id = ?').run(id).changes
        store.appendStateVersion({
          subjectId, entityType: 'relationship', entityId: id,
          diff: {
            reason: 'relationship_deleted',
            before: {
              target: row.target, summary: row.summary ?? '', evidence_count: Number(row.evidence_count) || 0,
              review_needed: Number(row.review_needed) || 0, review_note: row.review_note ?? null,
              version: Number(row.version) || 1,
            },
            after: null, actor,
          },
          sourceRef: 'process_privacy',
        })
        store.recordAudit(subjectId, 'relationship_deleted', { relationshipId: id, actor, evidenceDeleted: evidence })
        return { relationship, evidence }
      },
    })
    return {
      ok: true, deleted: { relationship: 1, evidence: counts.evidence }, tombstoneSeq: tomb.seq,
      authorization: authSummary(auth),
    }
  } finally {
    closeTombstone(tomb)
  }
}

/** Delete one evidence row by opaque handle (or raw id): C-08 bound, count recomputed. */
export function deleteEvidence({
  store, subjectId = 'default', handle, id = null, actor = 'owner', authorization = null, ledger = null, lease = null, now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const auth = authBinding({ store, subjectId, authorization, now })
  let row = null
  if (typeof handle === 'string' && handle.length > 0) row = resolveEvidenceHandle(store, subjectId, handle)
  if (!row && typeof id === 'string' && id.length > 0) {
    row = db.prepare('SELECT * FROM relationship_evidence WHERE id = ? AND subject_id = ?').get(id, subjectId) ?? null
  }
  if (!row) return { ok: false, reason: 'unknown_evidence', authorization: authSummary(auth) }
  const targets = [
    row.id, row.evidence_ref, row.source_key,
    typeof row.evidence_ref === 'string' ? row.evidence_ref.split('#')[0] : null,
  ].filter((entry) => typeof entry === 'string' && entry.length > 0)
  const tomb = appendTombstone(ledger, tombstoneEvent({
    auth, subjectId, scope: 'relationship_evidence_delete', targetRef: `evidence:${row.id}`, targets, now,
  }))
  try {
    const out = commitTransaction({
      store, lease, key: `evidence-delete:${row.id}:${now}`,
      fn: () => {
        const deleted = db.prepare('DELETE FROM relationship_evidence WHERE id = ?').run(row.id).changes
        let recomputed = null
        try {
          recomputed = recomputeRelationshipEvidence(store, row.relationship_id, { now })
        } catch { recomputed = null }
        store.recordAudit(subjectId, 'relationship_evidence_deleted', {
          relationshipId: row.relationship_id, evidenceId: row.id, actor,
          evidenceCount: recomputed?.evidenceCount ?? null, reviewNeeded: recomputed?.reviewNeeded ?? null,
        })
        return { deleted, recomputed }
      },
    })
    return {
      ok: true, deleted: { evidence: out.deleted },
      relationship: out.recomputed
        ? { evidenceCount: out.recomputed.evidenceCount, reviewNeeded: out.recomputed.reviewNeeded, reviewNote: out.recomputed.reviewNote }
        : null,
      tombstoneSeq: tomb.seq, authorization: authSummary(auth),
    }
  } finally {
    closeTombstone(tomb)
  }
}

/** Delete one affect marker by opaque handle (or raw id): C-08 bound. */
export function deleteAffect({
  store, subjectId = 'default', id = null, handle = null, actor = 'owner', authorization = null, ledger = null, lease = null, now = Date.now(),
} = {}) {
  const db = dbOf(store)
  const auth = authBinding({ store, subjectId, authorization, now })
  let row = null
  if (typeof id === 'string' && id.length > 0) {
    row = db.prepare('SELECT * FROM affect_markers WHERE id = ? AND subject_id = ?').get(id, subjectId) ?? null
  }
  if (!row && typeof handle === 'string' && handle.length > 0) {
    const candidates = db.prepare('SELECT * FROM affect_markers WHERE subject_id = ? ORDER BY created_at, id').all(subjectId)
    row = candidates.find((item) => affectHandle(item.id) === handle) ?? null
  }
  if (!row) return { ok: false, reason: 'unknown_affect', authorization: authSummary(auth) }
  const targets = [row.id, ...parseArray(row.evidence_refs_json)]
    .filter((entry) => typeof entry === 'string' && entry.length > 0)
  const tomb = appendTombstone(ledger, tombstoneEvent({
    auth, subjectId, scope: 'affect_delete', targetRef: `affect:${row.id}`, targets, now,
  }))
  try {
    const deleted = commitTransaction({
      store, lease, key: `affect-delete:${row.id}:${now}`,
      fn: () => {
        const changes = db.prepare('DELETE FROM affect_markers WHERE id = ?').run(row.id).changes
        store.recordAudit(subjectId, 'affect_marker_deleted', { affectId: row.id, actor })
        return changes
      },
    })
    return { ok: true, deleted: { affect: deleted }, tombstoneSeq: tomb.seq, authorization: authSummary(auth) }
  } finally {
    closeTombstone(tomb)
  }
}

/* -------------------------------------------------------------------------- */
/* Read-only helpers                                                           */
/* -------------------------------------------------------------------------- */

/** Latest `inferences_purged.purge_at` from audit_log (null when never purged). */
export function latestPurgeAt(store, subjectId = 'default') {
  const db = dbOf(store)
  try {
    const row = db.prepare(`SELECT payload_json FROM audit_log
      WHERE subject_id = ? AND event = 'inferences_purged' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(subjectId)
    if (!row) return null
    let payload = null
    try { payload = JSON.parse(row.payload_json ?? '{}') } catch { payload = null }
    const at = Number(payload?.purge_at)
    return Number.isFinite(at) && at > 0 ? at : null
  } catch {
    return null
  }
}

/**
 * Settings-card view: switches, notice state, row counts, per-process latest
 * status and the latest purge time. Text-free; never returns raw ids/text.
 */
export function inferenceStatus({ store, root = null, subjectId = 'default', env = process.env } = {}) {
  const db = dbOf(store)
  let switches = { processes: null, heartbeat: null, usedWriteback: null, perProcess: null, sources: null, corrupt: false }
  try {
    const resolved = readProcessSwitches({ root, env })
    switches = {
      processes: resolved.processes,
      heartbeat: resolved.heartbeat,
      usedWriteback: resolved.usedWriteback,
      perProcess: resolved.perProcess ?? null,
      sources: resolved.sources,
      corrupt: resolved.corrupt === true,
    }
  } catch { /* unreadable switch file: stays unknown (null) */ }
  let habitEnabled = null
  try { habitEnabled = readHabitSwitch({ root, env }).enabled } catch { habitEnabled = null }
  let notice = { seen: false, seenAt: null }
  try {
    const resolved = readProcessesNoticeSeen(store, subjectId, { root })
    notice = { seen: resolved.seen === true, seenAt: resolved.seenAt ?? null }
  } catch { notice = { seen: false, seenAt: null } }
  const counts = {}
  for (const table of INFERENCE_TABLES) {
    try {
      counts[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE subject_id = ?`).get(subjectId)?.n ?? 0)
    } catch { counts[table] = null }
  }
  try {
    counts.relationships = Number(db.prepare('SELECT COUNT(*) AS n FROM relationships WHERE subject_id = ?').get(subjectId)?.n ?? 0)
  } catch { counts.relationships = null }
  try {
    counts.self_state_layers = Number(db.prepare(`SELECT COUNT(*) AS n FROM self_state_versions
      WHERE subject_id = ? AND layer IN ('slow','mid','fast')`).get(subjectId)?.n ?? 0)
  } catch { counts.self_state_layers = null }
  const processes = PROCESS_NAMES.map((process) => ({
    process,
    processVersion: registryEntry(process)?.version ?? null,
    enabled: switches.processes === null
      ? null
      : processEnabled(process, { processes: switches.processes, perProcess: switches.perProcess ?? {} }, process === 'habit' ? habitEnabled : undefined),
    lastRunAt: null, lastStatus: null, paused: null, consecutiveFailures: null,
  }))
  try {
    const rows = db.prepare('SELECT process, last_run_at, last_status, consecutive_failures, paused FROM process_state WHERE subject_id = ?').all(subjectId)
    const byProcess = new Map(rows.map((row) => [row.process, row]))
    for (const item of processes) {
      const row = byProcess.get(item.process)
      if (!row) continue
      item.lastRunAt = Number.isFinite(Number(row.last_run_at)) && Number(row.last_run_at) > 0 ? Number(row.last_run_at) : null
      item.lastStatus = row.last_status ?? null
      item.paused = Number(row.paused) === 1
      item.consecutiveFailures = Number(row.consecutive_failures) || 0
    }
  } catch { /* process_state not migrated yet: every item stays unknown */ }
  return {
    ok: true,
    switches,
    notice,
    counts,
    processes,
    // v2.1: declared entries are visible by name/version and only report their
    // pre-existing gate (they are never controlled by `processes`/`perProcess`).
    declared: PROCESSES.filter((entry) => entry.kind === 'declared').map((entry) => ({
      process: entry.id, processVersion: entry.version, kind: 'declared', gate: 'existing', enabled: null,
    })),
    purgeAt: latestPurgeAt(store, subjectId),
  }
}

export default {
  INFERENCE_TABLES, INFERENCE_SELF_STATE_LAYERS, INFERENCE_SENSITIVE_TERMS,
  inferenceTermsFound, affectHandle, purgeInferences,
  deleteRelationship, deleteEvidence, deleteAffect, latestPurgeAt, inferenceStatus,
}
