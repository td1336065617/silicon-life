/**
 * A3 business layer. ModelPort is deliberately small so a DSH adapter or a
 * local-model adapter can implement the same interface later.
 */
import { normalizeConfidence } from './index.mjs'
import { createHash } from 'node:crypto'
import { loadQuarantinedDiaryIds, scanAttachmentCoercion } from './diary-policy.mjs'
import { DEFAULT_LOOP_LIMITS, estimateTokens, tokensFromUsage } from './budget.mjs'
import { promoteCandidateToEntry } from './memory-entries.mjs'
import { applyUsageSignal } from './usage-signal.mjs'
import { looksLikeSystemText, normalizeKind } from './text-index.mjs'
import { isInstructionLike } from './trust-gate.mjs'
import {
  SCORING_HYBRID_V1, hybridRank, vecSearch, exactHitKeys, hitKey, parseKey,
} from './hybrid-retrieval.mjs'
import { relationshipRecallFor } from './relationship-recall.mjs'
import { correctedEpisodeIds, downweightCorrected, injectedInOtherSessions } from './recall-governance.mjs'
import { mmrSelect, applyRecentInjectedDecay } from './recall-diversity.mjs'
import { applyMemoryTierPriority } from './memory-tiers.mjs'
import { filterHitsByTimeWindow } from './recall-time.mjs'
import { findQueryEntities, evidenceEpisodeIdsForEntities, applyEntityBoost } from './recall-entities.mjs'
import { recordEpisodeGist, EPISODE_GIST_KINDS } from './episode-gists.mjs'

const RECALL_TRUST_LEVELS = new Set(['trusted_user', 'derived', 'untrusted'])

function positiveIntOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function envPositiveInt(name, fallback) {
  const raw = process.env?.[name]
  if (raw === undefined || raw === '') return fallback
  return positiveIntOr(raw, fallback)
}

function lifecycleSnapshot(store, subjectId) {
  try {
    if (typeof store?.getLifecycle !== 'function') return null
    const row = store.getLifecycle(subjectId)
    if (!row) return null
    return { state: row.state ?? null, epoch: row.epoch ?? null }
  } catch {
    return null
  }
}

function lifecycleFrozen(before, after) {
  if (!before) return false
  if (before.state !== 'active') return true
  if (!after) return true
  if (after.state !== 'active') return true
  return before.epoch !== null && before.epoch !== undefined && after.epoch !== before.epoch
}

export class LifeCore {
  constructor(store, model, options = {}) {
    this.store = store
    this.model = model
    this.now = options.now ?? (() => Date.now())
    // NFR-03: optional rolling model budget + bounded loops (configurable).
    // Without a budget the legacy behaviour is unchanged.
    this.budget = options.budget ?? null
    this.limits = {
      maxCandidatesPerEncode: positiveIntOr(
        options.maxCandidatesPerEncode, DEFAULT_LOOP_LIMITS.maxCandidatesPerEncode,
      ),
      maxConsolidateCandidates: positiveIntOr(
        options.maxConsolidateCandidates, DEFAULT_LOOP_LIMITS.maxConsolidateCandidates,
      ),
    }
    // FR-22: optional local embedding client. When it is absent (the default,
    // and every pre-batch-3 caller/FakeStore) recall keeps the legacy
    // synchronous FTS-only path.
    this.embedder = options.embedder ?? options.embedClient ?? null
    this.embedEnabled = options.embedEnabled !== false
    this.recallDeadlineMs = positiveIntOr(
      options.recallDeadlineMs ?? envPositiveInt('LIFE_RECALL_DEADLINE_MS', null), 3000,
    )
    // §8 env: LIFE_RECALL_TOP_K (per-route topK, default 20) and
    // LIFE_EMBED_MIN_SIM (semantic threshold; default 0.45 calibrated on recall-bench-30).
    // Invalid values fall back to the defaults instead of throwing.
    this.recallTopK = positiveIntOr(
      options.recallTopK ?? envPositiveInt('LIFE_RECALL_TOP_K', null), SCORING_HYBRID_V1.topK,
    )
    const minSimValue = options.embedMinSim ?? process.env?.LIFE_EMBED_MIN_SIM
    const minSimRaw = minSimValue === undefined || minSimValue === '' ? 0.45 : Number(minSimValue)
    this.embedMinSim = Number.isFinite(minSimRaw) && minSimRaw >= -1 && minSimRaw <= 1 ? minSimRaw : 0.45
  }

  /** Pre-call budget gate. Returns `{ allowed: true, suppressed: true }` without a budget. */
  _budgetGate(phase, input) {
    if (!this.budget) return { allowed: true, suppressed: true }
    return this.budget.tryConsume({
      phase,
      tokens: estimateTokens(input),
      now: this.now(),
    })
  }

  /** Reconcile the reserved estimate with the adapter's reported usage. */
  _settleBudget(gate) {
    if (!this.budget || !gate?.ticket) return
    const usage = tokensFromUsage(this.model?.lastUsage)
    if (usage !== null) this.budget.settle(gate.ticket, usage, { now: this.now() })
  }

  async encodeEpisode(episodeId) {
    const episode = this.store.getEpisode(episodeId)
    if (!episode) throw new Error(`episode not found: ${episodeId}`)
    // FR-10 full-chain freeze: no model call and no candidate write unless the
    // subject is active, and an answer that returns after a pause/archive/
    // retire/delete (or an epoch change) is discarded before it is stored.
    const lifecycleBefore = lifecycleSnapshot(this.store, episode.subject_id)
    if (lifecycleBefore && lifecycleBefore.state !== 'active') {
      return { episodeId: episode.id, candidateIds: [], discarded: true, reason: 'lifecycle_frozen' }
    }
    // NFR-03: a budget-exceeded encode skips the model call and writes nothing.
    const gate = this._budgetGate('encode', { episodeId: episode.id, content: episode.content })
    if (!gate.allowed) {
      return {
        episodeId: episode.id, candidateIds: [], discarded: false,
        budgetExceeded: true, reason: 'budget_exceeded', budget: gate,
      }
    }
    const candidates = await this.model.extractCandidates(episode)
    this._settleBudget(gate)
    if (lifecycleFrozen(lifecycleBefore, lifecycleSnapshot(this.store, episode.subject_id))) {
      return { episodeId: episode.id, candidateIds: [], discarded: true, reason: 'lifecycle_frozen' }
    }
    // Depth bound: a single encode writes at most K candidates (default 50).
    const all = Array.isArray(candidates) ? candidates : []
    const limited = all.slice(0, this.limits.maxCandidatesPerEncode)
    const added = []
    const gistIds = []
    let gateFiltered = 0
    for (const [index, candidate] of limited.entries()) {
      // FR-20 encode-side write gate (实现文档 §1.2/§3): framework/system
      // prompt text and instruction-like text never become candidates, and
      // the kind is normalized to the C-11 whitelist up front.
      const content = typeof candidate?.content === 'string' ? candidate.content : ''
      if (content.trim().length === 0) { gateFiltered += 1; continue }
      if (looksLikeSystemText(content) || isInstructionLike(content)) { gateFiltered += 1; continue }
      // v2.50.0 回忆分层：模型给的「总结/经验」（episode_summary）候选不进
      // 事实候选表，而是写进 episode_gists —— 召回时按问句粒度决定带原文
      // 还是带这层总结/经验（没有 gist 就回退原文）。
      const rawKind = String(candidate?.kind ?? '').trim().toLowerCase()
      const requested = candidate?.payload && typeof candidate.payload === 'object' ? candidate.payload.gistKind : undefined
      const isGistCandidate = rawKind === 'episode_gist'
        || (rawKind === 'episode_summary' && EPISODE_GIST_KINDS.includes(requested))
      if (isGistCandidate) {
        const gistKind = EPISODE_GIST_KINDS.includes(requested) ? requested : 'summary'
        const gist = recordEpisodeGist(this.store.db, {
          subjectId: episode.subject_id,
          episodeId: episode.id,
          kind: gistKind,
          text: content,
          confidence: normalizeConfidence(candidate.confidence),
          evidenceRefs: [`episode:${episode.id}`],
          now: this.now(),
        })
        if (gist?.ok) gistIds.push(gist.id)
        else gateFiltered += 1
        continue
      }
      const id = `${episode.id}:candidate:${index}`
      this.store.addCandidate({
        id,
        subjectId: episode.subject_id,
        kind: normalizeKind(candidate.kind ?? 'fact'),
        content,
        sourceRef: episode.id,
        confidence: normalizeConfidence(candidate.confidence),
        payload: candidate.payload ?? {},
        createdAt: this.now(),
      })
      added.push(id)
    }
    return {
      episodeId: episode.id, candidateIds: added, gistIds,
      truncatedCandidates: Math.max(0, all.length - limited.length),
      gateFiltered,
    }
  }

  async writeDiary(subjectId, day) {
    const lifecycleBefore = lifecycleSnapshot(this.store, subjectId)
    if (lifecycleBefore && lifecycleBefore.state !== 'active') {
      return { id: null, text: '', blocked: true, reason: 'lifecycle_frozen' }
    }
    const episodes = this.store.listEpisodes(subjectId, day)
    const gate = this._budgetGate('diary', {
      subjectId, day, episodes: (episodes ?? []).map((episode) => episode.content),
    })
    if (!gate.allowed) {
      return {
        id: null, text: '', blocked: true, reason: 'budget_exceeded',
        budgetExceeded: true, budget: gate,
      }
    }
    const text = await this.model.writeDiary({ subjectId, day, episodes })
    this._settleBudget(gate)
    if (lifecycleFrozen(lifecycleBefore, lifecycleSnapshot(this.store, subjectId))) {
      return { id: null, text: '', blocked: true, reason: 'lifecycle_frozen' }
    }
    const scan = scanAttachmentCoercion(typeof text === 'string' ? text : '')
    if (!scan.ok) {
      if (typeof this.store.recordAudit === 'function') {
        try {
          this.store.recordAudit(subjectId, 'ethics_gate_blocked', {
            day, surface: 'core_write_diary', issues: scan.issues.map((issue) => issue.code),
          })
        } catch { /* audit is best effort; nothing is written */ }
      }
      return { id: null, text: '', blocked: true, reason: 'ethics_blocked', issues: scan.issues }
    }
    const id = `diary:${subjectId}:${day}`
    this.store.addDiary({ id, subjectId, day, text, sourceRefs: episodes.map((episode) => episode.id), createdAt: this.now() })
    return { id, text }
  }

  async reflect(subjectId, day) {
    const lifecycleBefore = lifecycleSnapshot(this.store, subjectId)
    if (lifecycleBefore && lifecycleBefore.state !== 'active') {
      return { id: null, selfStateVersion: null, blocked: true, reason: 'lifecycle_frozen' }
    }
    // Legacy quarantine marks (audit_log only) keep a diary out of reflection
    // material even when its source_refs are non-empty.
    const quarantined = loadQuarantinedDiaryIds(this.store, subjectId)
    const diaries = this.store.listDiaries(subjectId, day).filter((diary) => !quarantined.has(diary.id))
    const prospective = this.store.listProspective(subjectId)
    const previous = this.store.latestSelfState(subjectId)
    const gate = this._budgetGate('reflection', {
      subjectId, day, diaries: diaries.map((diary) => diary.text),
      prospective: prospective.map((item) => item.content), previousState: previous?.text ?? '',
    })
    if (!gate.allowed) {
      return {
        id: null, selfStateVersion: null, blocked: true, reason: 'budget_exceeded',
        budgetExceeded: true, budget: gate,
      }
    }
    const result = await this.model.reflect({ subjectId, day, diaries, prospective, previousState: previous?.text ?? '' })
    this._settleBudget(gate)
    if (lifecycleFrozen(lifecycleBefore, lifecycleSnapshot(this.store, subjectId))) {
      return { id: null, selfStateVersion: null, blocked: true, reason: 'lifecycle_frozen' }
    }
    // Same anti-attachment / anti-guilt / anti-exaggeration gate as the
    // evidence-gated reflection: block the whole write and audit it.
    const textScan = scanAttachmentCoercion(typeof result?.text === 'string' ? result.text : '')
    const selfStateScan = scanAttachmentCoercion(typeof result?.selfState === 'string' ? result.selfState : '')
    if (!textScan.ok || !selfStateScan.ok) {
      const issues = [...textScan.issues, ...selfStateScan.issues]
      if (typeof this.store.recordAudit === 'function') {
        try {
          this.store.recordAudit(subjectId, 'ethics_gate_blocked', {
            day, surface: 'core_reflect', issues: issues.map((issue) => issue.code),
          })
        } catch { /* audit is best effort; nothing is written */ }
      }
      return { id: null, selfStateVersion: null, blocked: true, reason: 'ethics_blocked', issues }
    }
    const id = `reflection:${subjectId}:${day}`
    this.store.addReflection({
      id, subjectId, day, text: result.text,
      beforeState: previous?.text ?? '', afterState: result.selfState ?? previous?.text ?? '', createdAt: this.now(),
    })
    const version = (previous?.version ?? 0) + 1
    this.store.addSelfState({
      id: `self:${subjectId}:${version}`, subjectId, version,
      text: result.selfState ?? previous?.text ?? '', diff: result.diff ?? {}, createdAt: this.now(),
    })
    return { id, selfStateVersion: version }
  }

  addProspective(item) {
    this.store.addProspective({ ...item, createdAt: item.createdAt ?? this.now() })
  }

  checkProspective(subjectId, at = this.now(), { cue = '' } = {}) {
    return this.store.listProspective(subjectId, 'active').filter((item) => {
      if (item.due_at !== null && item.due_at <= at) return true
      let trigger = {}
      try { trigger = JSON.parse(item.trigger_json ?? '{}') } catch {}
      if (trigger.type === 'interval') {
        const every = Number(trigger.args?.every ?? trigger.every ?? 0)
        return every > 0 && item.due_at !== null && item.due_at <= at
      }
      if (trigger.type === 'user_message') {
        const contains = trigger.args?.contains ?? trigger.contains
        return typeof contains === 'string' && contains.length > 0 && String(cue).includes(contains)
      }
      return false
    })
  }

  markProspectiveSurfaced(items) {
    for (const item of items ?? []) {
      let trigger = {}
      try { trigger = JSON.parse(item.trigger_json ?? '{}') } catch {}
      if (trigger.type === 'interval') {
        const every = Number(trigger.args?.every ?? trigger.every ?? 1)
        const unitMs = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 }[trigger.args?.unit ?? trigger.unit ?? 'day'] ?? 86_400_000
        const base = Math.max(item.due_at ?? this.now(), this.now())
        this.store.setProspectiveDue(item.id, base + every * unitMs, 'active')
      } else {
        this.store.setProspectiveStatus(item.id, 'surfaced')
      }
    }
    return items?.length ?? 0
  }

  matchingEventProspectives(subjectId, eventType) {
    return this.store.listProspective(subjectId, 'active').filter((item) => {
      let trigger = {}
      try { trigger = JSON.parse(item.trigger_json ?? '{}') } catch {}
      return trigger.type === 'event' && (trigger.args?.event_type ?? trigger.event_type) === eventType
    })
  }

  triggerEventProspectives(subjectId, eventType, { at = this.now() } = {}) {
    const items = this.matchingEventProspectives(subjectId, eventType)
    for (const item of items) this.store.setProspectiveDue(item.id, at, 'active')
    return items
  }

  evaluateOpenDecisions(subjectId, { cue = '', at = this.now() } = {}) {
    const results = []
    for (const decision of this.store.listOpenDecisions(subjectId)) {
      if (!['open', 'waiting', 'review_due'].includes(decision.status)) continue
      if (decision.expires_at !== null && decision.expires_at <= at) {
        this.store.updateOpenDecision(decision.id, { status: 'expired', conditionStatus: 'unavailable' })
        results.push({ id: decision.id, conditionStatus: 'unavailable', status: 'expired' })
        continue
      }
      let condition = {}
      try { condition = JSON.parse(decision.wait_condition_json ?? '{}') } catch {}
      let conditionStatus = 'unavailable'
      if (decision.review_at !== null && decision.review_at <= at) conditionStatus = 'true'
      else if (condition.type === 'user_message') {
        const contains = condition.args?.contains ?? condition.contains
        conditionStatus = typeof contains === 'string' && String(cue).includes(contains) ? 'true' : 'false'
      } else if (condition.type === 'manual_review') conditionStatus = 'unavailable'
      if (conditionStatus === 'true') this.store.updateOpenDecision(decision.id, { status: 'review_due', conditionStatus })
      else this.store.updateOpenDecision(decision.id, { conditionStatus })
      results.push({ id: decision.id, conditionStatus, status: conditionStatus === 'true' ? 'review_due' : decision.status })
    }
    return results
  }

  async consolidate(subjectId) {
    const allCandidates = this.store.listCandidates(subjectId, 'candidate')
      .filter((candidate) => !candidate.source_ref || !this.store.getEpisode(candidate.source_ref)?.deleted)
    // Depth bound: one consolidate call considers at most M candidates
    // (oldest first, so a backlog drains deterministically).
    const candidates = allCandidates.slice(0, this.limits.maxConsolidateCandidates)
    const available = new Set(candidates.map((candidate) => candidate.id))
    // FR-10: no consolidate model call for a non-active subject, and an answer
    // that arrives after a pause / epoch move is discarded before any status
    // write (the caller's decay pass follows only when this returns normally).
    const lifecycleBefore = lifecycleSnapshot(this.store, subjectId)
    if (lifecycleBefore && lifecycleBefore.state !== 'active') {
      return {
        promote: [], reject: [], entries: [], rejected: [],
        error: null, retryPending: false, discarded: true, reason: 'lifecycle_frozen',
      }
    }
    const gate = this._budgetGate('consolidate', candidates.map((candidate) => ({
      id: candidate.id, kind: candidate.kind, content: candidate.content, confidence: candidate.confidence,
    })))
    if (!gate.allowed) {
      return {
        promote: [], reject: [], entries: [], rejected: [], error: null, retryPending: false,
        budgetExceeded: true, reason: 'budget_exceeded', budget: gate, candidates: candidates.length,
      }
    }
    try {
      const result = await this.model.consolidate({ subjectId, candidates })
      this._settleBudget(gate)
      if (lifecycleFrozen(lifecycleBefore, lifecycleSnapshot(this.store, subjectId))) {
        return {
          promote: [], reject: [], entries: [], rejected: [],
          error: null, retryPending: false, discarded: true, reason: 'lifecycle_frozen',
        }
      }
      const promote = [...new Set(Array.isArray(result?.promote) ? result.promote : [])]
        .filter((id) => available.has(id))
      const rejected = new Set(Array.isArray(result?.reject) ? result.reject : [])
      const reject = [...rejected].filter((id) => available.has(id) && !promote.includes(id))
      const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]))
      // FR-20: a promote verdict becomes a memory_entries row inside ONE
      // transaction, after the write gate. A gate-rejected candidate still
      // receives a `rejected` verdict with its reason, never a silent drop;
      // any storage failure throws and rolls the whole batch back to the
      // consolidation_retries path below.
      const outcome = this.store.transaction(() => {
        const entries = []
        const gateRejected = []
        for (const id of promote) {
          const verdict = promoteCandidateToEntry(this.store, byId.get(id), {
            now: this.now(), atomic: false, subjectId,
          })
          if (verdict.ok) {
            this.store.setCandidateStatus(id, 'promoted')
            entries.push({
              candidateId: id, entryId: verdict.entryId, action: verdict.action,
              duplicate: verdict.duplicate === true, evidenceCount: verdict.evidenceCount,
            })
          } else if (verdict.reason === 'guard_read_failed') {
            // Fail closed but retryable: a transient guard read failure must
            // not permanently reject a candidate (the transaction rolls back
            // and the consolidation_retries path takes over).
            throw new Error('recall guard read failed during promotion')
          } else {
            this.store.setCandidateStatus(id, 'rejected')
            gateRejected.push({ id, reason: verdict.reason })
            this.store.recordAudit(subjectId, 'memory_entry_gate_rejected', { candidateId: id, reason: verdict.reason })
          }
        }
        for (const id of reject) this.store.setCandidateStatus(id, 'rejected')
        return { entries, gateRejected }
      })
      if (promote.length > 0 || reject.length > 0) {
        this.store.recordAudit(subjectId, 'consolidate_gated', {
          promote: promote.length, reject: reject.length,
          entries: outcome.entries.length, gateRejected: outcome.gateRejected.length,
        })
      }
      const resolved = this.store.resolveConsolidationRetry(subjectId)
      if (resolved) {
        this.store.recordAudit(subjectId, 'consolidate_retry_resolved', { promote: promote.length, reject: reject.length })
      }
      return {
        promote, reject, entries: outcome.entries, rejected: outcome.gateRejected,
        error: null, retryPending: false, candidates: candidates.length,
      }
    } catch (error) {
      // A model or storage failure must not abort the decay pass that follows in
      // capture, and must not lose the fact that candidates still await verdict.
      const message = String(error?.message ?? error).slice(0, 500)
      const retry = this.store.recordConsolidationFailure(subjectId, {
        error: message,
        candidateIds: candidates.map((candidate) => candidate.id),
      })
      this.store.recordAudit(subjectId, 'consolidate_failed', {
        message, attempts: retry.attempts, candidates: candidates.length,
      })
      return { promote: [], reject: [], error: message, retryPending: true, attempts: retry.attempts }
    }
  }

  decayCandidates(subjectId, { now = this.now(), halfLifeMs = 14 * 24 * 3600 * 1000, threshold = 0.2 } = {}) {
    const decayed = []
    const failed = []
    const safeHalfLife = Number.isFinite(halfLifeMs) && halfLifeMs > 0 ? halfLifeMs : 14 * 24 * 3600 * 1000
    const safeThreshold = Number.isFinite(threshold) ? Math.min(1, Math.max(0, threshold)) : 0.2
    for (const candidate of this.store.listCandidates(subjectId, 'candidate')) {
      try {
        const stored = normalizeConfidence(candidate.confidence)
        const age = Math.max(0, now - candidate.created_at)
        const confidence = stored * Math.pow(0.5, age / safeHalfLife)
        if (confidence < safeThreshold) {
          this.store.updateCandidate(candidate.id, { status: 'decayed', confidence })
          decayed.push(candidate.id)
        } else if (confidence !== stored || candidate.confidence !== stored) {
          this.store.updateCandidate(candidate.id, { status: 'candidate', confidence })
        }
      } catch (error) {
        // One bad row must not stop every later candidate from converging.
        failed.push({ id: candidate.id, message: String(error?.message ?? error).slice(0, 300) })
      }
    }
    if (failed.length > 0) {
      try {
        this.store.recordAudit(subjectId, 'candidate_decay_failed', { failed: failed.length, samples: failed.slice(0, 5) })
      } catch {}
    }
    return decayed
  }

  /**
   * FR-22 recall.
   *
   * Backward compatibility: without an injected `embedder` (the default, and
   * every pre-batch-3 caller) this is the legacy synchronous FTS-only path and
   * keeps writing the legacy `recall_traces` row. With an `embedder` it
   * returns a Promise and runs FTS + vector in parallel under one independent
   * deadline; the v3 trace is written by capture.js (core stays read-only:
   * no DB write, no WriterLease).
   *
   * @param {string} query
   * @param {{sessionId?:string|null, turnId?:string|null, budget?:number, candidateLimit?:number|null,
   *   now?:number, deadlineMs?:number, turnKey?:string|null}} [options]
   */
  recall(query, options = {}) {
    if (!this.embedder) return this._recallSync(query, options)
    return this._recallHybrid(query, options)
  }

  /** Runtime switch for the local semantic route (batch-5 settings toggle). */
  setEmbedEnabled(enabled) {
    this.embedEnabled = enabled !== false
    return this.embedEnabled
  }

  /**
   * FR-20 / batch 5: recall stats write-back for injected long-term entries.
   * `recall_count` +1 per injected recall; `unique_query_count` +1 only when
   * the query hash differs from the last one recorded for that entry; sets
   * `last_recalled_at`. Best effort by contract: never throws, callers treat
   * a failure (e.g. a busy writer lease) as "not counted this time".
   */
  recordRecallStats(selected = [], { query = '', queryHash = null, now = null } = {}) {
    try {
      const at = Number.isFinite(Number(now)) ? Number(now) : this.now()
      const hash = queryHash ?? createHash('sha256').update(String(query ?? '')).digest('hex').slice(0, 32)
      const ids = [...new Set((Array.isArray(selected) ? selected : [])
        .filter((item) => item && (item.source_kind === 'memory_entry' || item.sourceKind === 'memory_entry'))
        .map((item) => String(item.id ?? ''))
        .filter((id) => id.length > 0))]
      const updated = []
      for (const id of ids) {
        if (typeof this.store?.recordMemoryEntryRecall !== 'function') break
        const result = this.store.recordMemoryEntryRecall(id, { queryHash: hash, now: at })
        if (result) updated.push(result)
      }
      return { ok: true, updated: updated.length, unique: updated.filter((item) => item.unique).length, queryHash: hash, ids: updated.map((item) => item.id) }
    } catch (error) {
      return { ok: false, updated: 0, unique: 0, error: String(error?.message ?? error).slice(0, 200) }
    }
  }

  /**
   * FR-36 / C-11 increment: settle one weak `usage_signal` for an injected
   * memory entry. The trace stage itself is written by `recall-trace.mjs`
   * (`recordUsageSignal`); this method is the C-11 column writeback
   * (`usage_signal_count+1`, `last_usage_signal_at=now`, EMA on
   * `usage_score`) and only writes when `writeback === true`. `strength` is
   * never touched. Best effort: never throws.
   */
  recordUsageSignal(entryId, { trace = null, signal = null, writeback = false, now = null } = {}) {
    try {
      const at = Number.isFinite(Number(now)) ? Number(now) : this.now()
      return applyUsageSignal({
        store: this.store,
        subjectId: trace?.subjectId ?? null,
        trace,
        entryId,
        signal,
        writeback: writeback === true,
        now: at,
      })
    } catch (error) {
      return { ok: false, applied: false, reason: 'error', error: String(error?.message ?? error).slice(0, 200) }
    }
  }

  /** Legacy FTS-only path (no embedder): keeps old fields + legacy trace write. */
  _recallSync(query, {
    sessionId = null, turnId = null, budget = 5, candidateLimit = null, subjectId = 'default',
    mmr = false, mmrLambda = 0.7, recentDecay = false, recentDecayHours = 24, recentDecayFactor = 0.7,
    timeIntent = null, timeWindow = true, entityBoost = true,
  } = {}) {
    const started = this.now()
    // v1.0 batch 2: `candidateLimit` decouples the candidate pool from the
    // injection budget. Absent (undefined/null) keeps the 0.9.1 behaviour.
    const limit = Number.isInteger(candidateLimit) && candidateLimit > 0
      ? candidateLimit
      : (Number.isInteger(budget) && budget > 0 ? budget : 5)
    // v2.38.0: MMR 要从更大的池子里挑（池子 = 3×limit）；不开 MMR 时池子 = limit（旧行为）。
    const poolLimit = mmr === true ? Math.max(limit * 3, limit + 5) : limit
    const episodeHits = this.store.searchEpisodes(query, poolLimit).map((hit) => ({ ...hit, source_kind: 'episode' }))
    // FR-20: long-term entries join the recall pool. `derived_summary`
    // (injectable=0) is never auto-injected/returned here; it is only visible
    // on the memory page until an owner pins it.
    const entryHits = typeof this.store.searchEntriesFts === 'function'
      ? this.store.searchEntriesFts(query, poolLimit)
        .filter((entry) => entry.derivation === 'direct' && Number(entry.injectable) === 1)
        .map((entry) => ({ ...entry, role: null, source_kind: 'memory_entry' }))
      : []
    const seenContent = new Set()
    let hits = []
    for (const hit of [...entryHits, ...episodeHits]) {
      if (seenContent.has(hit.content)) continue
      seenContent.add(hit.content)
      hits.push(hit)
      if (hits.length >= poolLimit) break
    }
    // v2.39.0 时间窗召回：默认只放现在有效的条目；问句带「以前/上次…」→ 放宽（episode 不受影响）。
    try {
      if (timeWindow !== false) {
        const tw = filterHitsByTimeWindow(hits, { query, now: started, intent: timeIntent })
        if (tw.suppressed.length > 0) hits = tw.kept
      }
    } catch { /* best effort，不挡召回 */ }
    // v2.39.0 实体信号：问句命中已确认实体 → 提到它的记忆排前（只调顺序，不改范围/内容）。
    try {
      if (entityBoost !== false) {
        const entityMatches = findQueryEntities(this.store?.db, { subjectId, query })
        if (entityMatches.length > 0) {
          const evidenceIds = evidenceEpisodeIdsForEntities(this.store?.db, {
            subjectId, entityIds: entityMatches.map((item) => item.entityId),
          })
          if (applyEntityBoost(hits, entityMatches, { evidenceEpisodeIds: evidenceIds }) > 0) {
            hits = hits.slice().sort((a, b) => (Number(b.entityScore) || 0) - (Number(a.entityScore) || 0))
          }
        }
      }
    } catch { /* best effort，不挡召回 */ }
    // v2.38.0 最近注入软衰减：别的对话窗口最近 24h 注入过的 id 排到最后（不删）。
    if (recentDecay === true && hits.length > 1) {
      try {
        const hours = Number.isFinite(Number(recentDecayHours)) ? Math.max(0, Number(recentDecayHours)) : 24
        const recentIds = injectedInOtherSessions(this.store?.db, {
          subjectId, sessionId, sinceMs: started - hours * 3600 * 1000,
        })
        if (recentIds.size > 0) {
          const normal = []
          const demoted = []
          for (const hit of hits) {
            if (recentIds.has(hit.id)) { hit.recentInjected = true; demoted.push(hit) } else normal.push(hit)
          }
          if (demoted.length > 0) hits = [...normal, ...demoted]
        }
      } catch { /* best effort，不挡召回 */ }
    }
    // v2.38.0 MMR 多样性：池子大于 limit 时按「相关度 − 与已选的相似度」贪心挑。
    if (mmr === true && hits.length > limit) {
      const total = hits.length
      // 同步路径没有混合分：用排名位置做温和的相关度（1 → 0.5），给多样性留余量。
      const rankedForMmr = hits.map((hit, index) => ({ ...hit, hybridScore: 1 - (0.5 * index) / Math.max(1, total - 1) }))
      hits = mmrSelect(rankedForMmr, { limit, lambda: mmrLambda })
        .map((item) => { const copy = { ...item }; delete copy.hybridScore; return copy })
    } else if (hits.length > limit) {
      hits = hits.slice(0, limit)
    }
    hits.forEach((hit, index) => { hit.rank = index + 1 })
    this.store.addRecallTrace({
      id: `recall:${sessionId ?? 'local'}:${turnId ?? this.now()}`,
      sessionId, turnId, cue: [query], candidateIds: hits.map((hit) => hit.id),
      selectedIds: hits.map((hit) => hit.id), injectedIds: [],
      reason: hits.length ? 'fts_hit' : 'no_hit', budget: limit, latencyMs: this.now() - started,
      createdAt: this.now(),
    })
    return hits
  }

  /** Combined FTS hits: entries first (existing precedence), then episodes. */
  _recallFtsHits(query, limit) {
    const episodeHits = this.store.searchEpisodes(query, limit).map((hit) => ({ ...hit, source_kind: 'episode' }))
    const entryHits = typeof this.store.searchEntriesFts === 'function'
      ? this.store.searchEntriesFts(query, limit)
        .filter((entry) => entry.derivation === 'direct' && Number(entry.injectable) === 1)
        .map((entry) => ({ ...entry, role: null, source_kind: 'memory_entry' }))
      : []
    return [...entryHits, ...episodeHits]
  }

  _episodeTrustLevel(row, hit) {
    let envRow = null
    try {
      if (typeof this.store?.getSourceEnvelope === 'function') {
        envRow = this.store.getSourceEnvelope(row?.id ?? hit?.id) ?? null
      }
    } catch { envRow = null }
    if (envRow && RECALL_TRUST_LEVELS.has(envRow.trust)) return envRow.trust
    const role = hit?.role ?? row?.role
    if (role === 'user') return 'trusted_user'
    if (role === 'assistant') return 'derived'
    return 'untrusted'
  }

  _entryTrustLevel(row) {
    if (row?.trust && RECALL_TRUST_LEVELS.has(row.trust)) return row.trust
    let envRow = null
    try {
      if (typeof this.store?.getSourceEnvelope === 'function') {
        const ref = row?.source_envelope_id ?? row?.id
        if (ref) envRow = this.store.getSourceEnvelope(ref) ?? null
      }
    } catch { envRow = null }
    if (envRow && RECALL_TRUST_LEVELS.has(envRow.trust)) return envRow.trust
    // A memory entry's default trust is `derived` -> 0.75 (direct entries) and
    // derived summaries stay `derived`; untrusted only comes from the source
    // envelope.
    return 'derived'
  }

  _recallMetaFor(key, canonical, ftsByKey) {
    const parsed = parseKey(key)
    if (!parsed) return {}
    const canon = canonical.get(key) ?? null
    const ftsHit = ftsByKey.get(key) ?? null
    if (parsed.owner_type === 'memory_entry') {
      const row = canon ?? ftsHit
      if (!row) return { source_kind: 'memory_entry' }
      return {
        source_kind: 'memory_entry',
        created_at: Number.isFinite(Number(row.created_at)) ? Number(row.created_at) : null,
        updated_at: Number.isFinite(Number(row.updated_at)) ? Number(row.updated_at) : null,
        last_recalled_at: row.last_recalled_at === null || row.last_recalled_at === undefined
          ? null : Number(row.last_recalled_at),
        importance: Number.isFinite(Number(row.importance)) ? Number(row.importance) : undefined,
        trust: this._entryTrustLevel(row),
        valid_from: row.valid_from === null || row.valid_from === undefined ? null : Number(row.valid_from),
        valid_to: row.valid_to === null || row.valid_to === undefined ? null : Number(row.valid_to),
      }
    }
    let episode = null
    try {
      if (typeof this.store?.getEpisode === 'function') episode = this.store.getEpisode(parsed.owner_id)
    } catch { episode = null }
    const row = { ...(canon ?? {}), ...(episode ?? {}), ...(ftsHit ?? {}) }
    return {
      source_kind: 'episode',
      created_at: Number.isFinite(Number(row.created_at)) ? Number(row.created_at) : null,
      updated_at: Number.isFinite(Number(row.updated_at)) ? Number(row.updated_at) : null,
      importance: 0.5,
      trust: this._episodeTrustLevel(row, ftsHit),
    }
  }

  /**
   * Semantic route. Never throws: every failure maps to a `degrade` code and
   * an empty vecHits list. Read-only (no DB write, no lease).
   * Returns {vecHits, active, degrade}.
   */
  async _vectorRoute(query, { deadlineAt } = {}) {
    const inactive = (degrade) => ({ vecHits: [], active: false, degrade })
    if (this.embedEnabled === false) return inactive('embed_unavailable')
    const embedder = this.embedder
    if (!embedder) return inactive('embed_unavailable')
    const hasEmbed = typeof embedder.embedOne === 'function' || typeof embedder.embed === 'function'
    if (!hasEmbed) return inactive('embed_unavailable')
    if (
      typeof this.store?.listEmbeddableRows !== 'function'
      || typeof this.store?.loadEmbeddings !== 'function'
      || typeof this.store?.getEmbeddingMeta !== 'function'
    ) return inactive('no_index')

    let meta = null
    try { meta = this.store.getEmbeddingMeta() } catch { meta = null }
    if (!meta) return inactive('no_index')
    if (meta.status === 'rebuilding') return inactive('rebuilding')
    if (meta.status === 'rebuild_required') return inactive('rebuild_required')
    if (meta.status !== 'ready') return inactive('no_index')
    // Never mix identities: the embedder must be the model/dim meta names.
    const model = String(meta.model_id)
    const dim = Number(meta.dim)
    if (String(embedder.model ?? '') !== model || Number(embedder.dim) !== dim) {
      return inactive('rebuild_required')
    }

    let stored = []
    try { stored = this.store.loadEmbeddings({ model, dim }, { skipInvalid: true }) } catch { stored = [] }
    if (!Array.isArray(stored) || stored.length === 0) return inactive('no_index')

    const remaining = Number.isFinite(deadlineAt) ? deadlineAt - this.now() : Infinity
    if (remaining <= 0) return inactive('deadline')

    const started = this.now()
    let timedOut = false
    let timer = null
    const embedStarted = this.now()
    const embedPromise = Promise.resolve().then(() => {
      if (typeof embedder.embedOne === 'function') return embedder.embedOne(query)
      return Promise.resolve(embedder.embed([query])).then((vectors) => (Array.isArray(vectors) ? vectors[0] : null))
    })
    // The losing side of the deadline race must never become an unhandled rejection.
    embedPromise.catch(() => {})
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        const error = new Error('RECALL_DEADLINE')
        error.code = 'RECALL_DEADLINE'
        reject(error)
      }, Math.max(1, remaining))
      if (timer && typeof timer.unref === 'function') timer.unref()
    })
    let queryVector = null
    try {
      queryVector = await Promise.race([embedPromise, timeoutPromise])
    } catch (error) {
      if (timedOut || error?.code === 'RECALL_DEADLINE') return inactive('deadline')
      return inactive('embed_unavailable')
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (!queryVector || typeof queryVector.length !== 'number' || queryVector.length !== dim) {
      return inactive('embed_unavailable')
    }
    try {
      this.budget?.recordLocal?.('embed', { rows: 1, ms: Math.max(0, this.now() - embedStarted) })
    } catch { /* local accounting is best effort; recall must not fail */ }

    let vecHits = []
    try {
      vecHits = vecSearch(this.store, queryVector, {
        model, dim, topK: this.recallTopK, now: this.now(), minScore: this.embedMinSim,
      })
    } catch { vecHits = [] }
    if (vecHits.length === 0) return inactive('no_index')
    return { vecHits, active: true, degrade: null }
  }

  async _recallHybrid(query, {
    sessionId = null, turnId = null, budget = 5, candidateLimit = null, now = null, deadlineMs = null, turnKey = null,
    subjectId = 'default',
    mmr = false, mmrLambda = 0.7, recentDecay = false, recentDecayHours = 24, recentDecayFactor = 0.7,
    timeIntent = null, timeWindow = true, entityBoost = true,
  } = {}) {
    // The deadline is measured on THIS clock; `now` only drives recency
    // scoring (tests may inject a fixed scoring clock without breaking the
    // wall-clock deadline).
    const started = this.now()
    // v2.44.0 审计 P1-2：now=null/undefined 时 Number(null)=0 是有限数 → 会把
    // v2.39 时间窗的 valid_from>0 条目全判为「未来」滤掉。null/空 = 缺省用 started。
    const scoringNow = (now === null || now === undefined || now === '' || !Number.isFinite(Number(now)))
      ? started
      : Number(now)
    const limit = Number.isInteger(candidateLimit) && candidateLimit > 0
      ? candidateLimit
      : (Number.isInteger(budget) && budget > 0 ? budget : 5)
    const passDeadlineMs = positiveIntOr(deadlineMs, this.recallDeadlineMs)
    const deadlineAt = started + passDeadlineMs
    const routeLimit = Math.max(limit, this.recallTopK)
    const ftsHits = this._recallFtsHits(query, routeLimit)
    const vector = await this._vectorRoute(query, { deadlineAt })
    const activeRoutes = vector.active ? 2 : 1
    const exactKeys = exactHitKeys(query, ftsHits)

    const canonical = new Map()
    try {
      if (typeof this.store?.listEmbeddableRows === 'function') {
        for (const row of this.store.listEmbeddableRows()) canonical.set(`${row.owner_type}:${row.owner_id}`, row)
      }
    } catch { /* metadata lookup is best effort */ }
    const ftsByKey = new Map()
    for (const hit of ftsHits) {
      const key = hitKey(hit)
      if (key && !ftsByKey.has(key)) ftsByKey.set(key, hit)
    }

    const ranked = hybridRank({
      ftsHits,
      vecHits: vector.vecHits,
      activeRoutes,
      exactKeys,
      now: scoringNow,
      query: String(query ?? ''),
      metaOf: (key) => this._recallMetaFor(key, canonical, ftsByKey),
    })

    // v2.39.0 时间窗召回：默认只放现在有效的条目；问句带「以前/上次…」→ 放宽。
    // 只筛 memory_entry（episode 原文不受影响）；被筛掉的记在 ranked 之外的 suppressed。
    try {
      if (timeWindow !== false) {
        const timeFiltered = filterHitsByTimeWindow(ranked, { query: String(query ?? ''), now: scoringNow, intent: timeIntent })
        if (timeFiltered.suppressed.length > 0) ranked.splice(0, ranked.length, ...timeFiltered.kept)
      }
    } catch { /* best effort，不挡召回 */ }

    // v2.7.0 关系进召回：query 提到某个关系对象时，命中其证据的条目 +0.08 分并重排。
    // 只影响排序；不改召回语义的其他部分，也不改条目的内容/证据。
    let relationshipMatched = null
    try {
      relationshipMatched = relationshipRecallFor({ db: this.store?.db, subjectId, query: String(query ?? '') })
      if (relationshipMatched && relationshipMatched.keyTargets.size > 0) {
        let touched = 0
        for (const row of ranked) {
          const target = relationshipMatched.keyTargets.get(row.key)
          if (target === undefined) continue
          row.hybridScore = Math.min(1, Number(row.hybridScore) + relationshipMatched.boost)
          row.relationshipTarget = target
          touched += 1
        }
        if (touched > 0) {
          ranked.sort((a, b) => Number(b.hybridScore) - Number(a.hybridScore)
            || Number(b.relNorm) - Number(a.relNorm)
            || String(a.key).localeCompare(String(b.key)))
        }
      }
    } catch { relationshipMatched = null }

    // v2.39.0 实体信号进检索打分：问句命中已确认实体 → 提到它的记忆 hybridScore +entityScore（≤0.10）。
    try {
      if (entityBoost !== false) {
        const entityMatches = findQueryEntities(this.store?.db, { subjectId, query: String(query ?? '') })
        if (entityMatches.length > 0) {
          const evidenceIds = evidenceEpisodeIdsForEntities(this.store?.db, {
            subjectId, entityIds: entityMatches.map((item) => item.entityId),
          })
          if (applyEntityBoost(ranked, entityMatches, { evidenceEpisodeIds: evidenceIds }) > 0) {
            ranked.sort((a, b) => Number(b.hybridScore) - Number(a.hybridScore)
              || Number(b.relNorm) - Number(a.relNorm)
              || String(a.key).localeCompare(String(b.key)))
          }
        }
      }
    } catch { /* best effort，不挡召回 */ }

    // v2.22.0 记忆分层：语义层（memory_entry）+0.06；72h 内 episode +0.02（近期原文入口）。
    // 只调排序；范围/内容/证据都不动，episode 不会被踢出去。
    try {
      if (applyMemoryTierPriority(ranked, { now: scoringNow }) > 0) {
        ranked.sort((a, b) => Number(b.hybridScore) - Number(a.hybridScore)
          || Number(b.relNorm) - Number(a.relNorm)
          || String(a.key).localeCompare(String(b.key)))
      }
    } catch { /* 分层加权 best effort，不挡召回 */ }

    // v2.19.0 纠正后降权：被纠正过的 episode 乘 0.5 分并标 corrected（trust-gate 会判 uncertain）。
    // 仍然可召回（纠正记录是重新读它的方式），但排后、语气变「模糊可能记混」。
    try {
      const corrected = correctedEpisodeIds(this.store?.db, subjectId)
      if (downweightCorrected(ranked, corrected) > 0) {
        ranked.sort((a, b) => Number(b.hybridScore) - Number(a.hybridScore)
          || Number(b.relNorm) - Number(a.relNorm)
          || String(a.key).localeCompare(String(b.key)))
      }
    } catch { /* 纠正降权 best effort，不挡召回 */ }

    // v2.38.0 最近注入软衰减：别的对话窗口最近注入过的 id 乘 0.7（仍可召回、只排后；
    // 同一个窗口的硬冷却由 v2.36 的 recall-governance 管）。
    try {
      if (recentDecay === true) {
        const hours = Number.isFinite(Number(recentDecayHours)) ? Math.max(0, Number(recentDecayHours)) : 24
        const recentIds = injectedInOtherSessions(this.store?.db, {
          subjectId, sessionId, sinceMs: scoringNow - hours * 3600 * 1000,
        })
        if (applyRecentInjectedDecay(ranked, recentIds, {
          factor: Number.isFinite(Number(recentDecayFactor)) ? Number(recentDecayFactor) : 0.7,
        }) > 0) {
          ranked.sort((a, b) => Number(b.hybridScore) - Number(a.hybridScore)
            || Number(b.relNorm) - Number(a.relNorm)
            || String(a.key).localeCompare(String(b.key)))
        }
      }
    } catch { /* best effort，不挡召回 */ }

    const seenContent = new Set()
    const hits = []
    // v2.38.0: 开 MMR 时多收一些候选（池子 = 3×limit），挑完再截到 limit。
    const poolLimit = mmr === true ? Math.max(limit * 3, limit + 5) : limit
    for (const candidate of ranked) {
      if (hits.length >= poolLimit) break
      const canon = canonical.get(candidate.key) ?? null
      const ftsHit = candidate.ftsHit ?? null
      let base = null
      if (ftsHit) base = { ...ftsHit }
      else {
        let row = canon
        if (!row) {
          try {
            row = candidate.owner_type === 'memory_entry'
              ? this.store.getMemoryEntry?.(candidate.owner_id)
              : this.store.getEpisode?.(candidate.owner_id)
          } catch { row = null }
        }
        if (!row || row.deleted === 1) continue
        base = {
          id: row.id,
          content: row.content,
          created_at: row.created_at,
          kind: row.kind ?? null,
          role: candidate.owner_type === 'memory_entry' ? null : (row.role ?? null),
        }
      }
      if (candidate.owner_type === 'memory_entry') {
        const entry = canon ?? ftsHit
        if (!entry || entry.derivation !== 'direct' || Number(entry.injectable) !== 1) continue
      }
      const content = String(base.content ?? canon?.content ?? '')
      if (seenContent.has(content)) continue
      seenContent.add(content)
      hits.push({
        ...base,
        id: candidate.owner_id,
        content,
        role: candidate.owner_type === 'memory_entry' ? null : (base.role ?? canon?.role ?? null),
        source_kind: candidate.source_kind,
        ...(candidate.relationshipTarget ? { relationshipTarget: candidate.relationshipTarget } : {}),
        ...(candidate.corrected ? { corrected: true } : {}),
        ...(candidate.semanticLayer ? { semanticLayer: true } : {}),
        ...(candidate.recentEpisode ? { recentEpisode: true } : {}),
        ...(candidate.entityHits ? { entityHits: candidate.entityHits, entityScore: candidate.entityScore } : {}),
        score: candidate.hybridScore,
        relNorm: candidate.relNorm,
        semanticScore: candidate.semanticScore,
        lexicalScore: candidate.lexicalScore,
        exact: candidate.exact,
        hybridScore: candidate.hybridScore,
        recency: candidate.recency,
        importance: candidate.importance,
        trust: candidate.trust,
        routes: candidate.routes,
        activeRoutes: { fts: true, vector: vector.active === true },
        ftsRank: candidate.ftsRank,
        vecRank: candidate.vecRank,
        hybridVersion: candidate.hybridVersion,
        valid_from: candidate.valid_from ?? null,
        valid_to: candidate.valid_to ?? null,
        degrade: vector.degrade ?? null,
        rank: hits.length + 1,
      })
    }
    if (mmr === true && hits.length > limit) {
      const picked = mmrSelect(hits, { limit, lambda: mmrLambda })
      picked.forEach((item, index) => { item.rank = index + 1 })
      return picked
    }
    return hits
  }
}

export const DeterministicModel = {
  async extractCandidates(episode) {
    return [{ kind: 'episode_summary', content: episode.content, confidence: 1 }]
  },
  async writeDiary({ day, episodes }) {
    return `${day}：记录了 ${episodes.length} 段经历。`
  },
  async reflect({ previousState }) {
    return { text: '回顾了最近的日记与未完成事项。', selfState: previousState || '我还在形成自己的状态。', diff: {} }
  },
  async consolidate({ candidates }) {
    return { promote: candidates.map((candidate) => candidate.id), reject: [] }
  },
}
