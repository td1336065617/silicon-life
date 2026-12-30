/**
 * migrations.mjs — versioned migration runner (NFR-13, schema v1..v6).
 *
 * v0.8 schema v4 adds the long-term semantic layer and the bigram token index.
 * v0.9 schema v5 adds the process/affect/evidence tables. v1.0 schema v6 adds
 * the 15 context/document/graph tables (NFR-19/NFR-23).
 * This module owns the whole version history so that a database is always
 * opened through one path:
 *
 *   0 (fresh) ─▶ v1 base tables ─▶ v2 open_decisions columns
 *              ─▶ v3 confidence normalisation ─▶ v4 semantic layer + FTS tokens
 *              ─▶ v5 process layer ─▶ v6 context/documents/graph
 *
 * Guarantees:
 *  - pre-check: PRAGMA integrity_check + a known, gap-free version history.
 *    v1–v3 are legal starting points and MUST NOT be rejected just because
 *    they are not v4 yet (A4 / NFR-13).
 *  - encrypted pre-migration backup (AES-256-GCM via encryption.mjs) before any
 *    mutation of an existing (version >= 1) database; key from options, then
 *    `LIFE_BACKUP_KEY`, then `<db dir>/keys/backup.key`.
 *  - each version applies its own DDL + JS backfill inside one transaction;
 *    a failing step rolls back that step only and reports the backup path.
 *  - post-check: strong structural validation of v4 (tables, columns, indexes,
 *    `memory_entries_fts`, `episodes_fts_tokens` coverage, `schema_migrations`
 *    contains 4). Failure refuses startup and points at the backup.
 *  - idempotent: re-running on a current database applies nothing.
 *  - dry-run: migrate a throw-away copy of the database file under os.tmpdir()
 *    and leave the source untouched.
 *  - optional WriterLease assertion at every mutation boundary.
 *
 * Old `episodes_fts` is intentionally kept for one release (dual write lives
 * in index.mjs); v0.8 does not drop it.
 */
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { encryptBackup } from './encryption.mjs'
import { buildIndexText } from './text-index.mjs'
import { bandForWeight, DEFAULT_WEIGHT } from './people-rules.mjs'

export const CURRENT_SCHEMA_VERSION = 19
/** Versions this build knows how to migrate from. */
export const KNOWN_SCHEMA_VERSIONS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
/** Versions startup-guard accepts as an already-valid starting point. */
export const STARTABLE_SCHEMA_VERSIONS = Object.freeze([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])

export const MIGRATION_CODES = Object.freeze({
  INVALID_TARGET: 'MIGRATION_INVALID_TARGET',
  DB_REQUIRED: 'MIGRATION_DB_REQUIRED',
  PRE_CHECK_FAILED: 'MIGRATION_PRE_CHECK_FAILED',
  POST_CHECK_FAILED: 'MIGRATION_POST_CHECK_FAILED',
  STEP_FAILED: 'MIGRATION_STEP_FAILED',
  BACKUP_KEY_MISSING: 'MIGRATION_BACKUP_KEY_MISSING',
  BACKUP_FAILED: 'MIGRATION_BACKUP_FAILED',
  LEASE_LOST: 'MIGRATION_LEASE_LOST',
  DRY_RUN_UNSUPPORTED: 'MIGRATION_DRY_RUN_UNSUPPORTED',
})

export class MigrationError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'MigrationError'
    this.code = code
    this.details = details
  }
}

/* -------------------------------------------------------------------------- */
/* Confidence normalisation (v3) — kept here so the runner is self-contained;  */
/* index.mjs re-exports it for core.mjs (no duplicate implementation).         */
/* -------------------------------------------------------------------------- */

export const CONFIDENCE_LEVELS = Object.freeze({ low: 0.3, medium: 0.6, high: 0.9 })
const CONFIDENCE_DEFAULT = 0
const NUMERIC_CONFIDENCE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

/**
 * Normalize a model- or legacy-supplied confidence into a finite number in [0, 1].
 * Accepts numbers, decimal numeric strings, and low/medium/high (case-insensitive).
 */
export function normalizeConfidence(value, fallback = CONFIDENCE_DEFAULT) {
  const safeFallback = typeof fallback === 'number' && Number.isFinite(fallback)
    ? Math.min(1, Math.max(0, fallback))
    : 0
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : safeFallback
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === '') return safeFallback
    if (Object.hasOwn(CONFIDENCE_LEVELS, text)) return CONFIDENCE_LEVELS[text]
    if (!NUMERIC_CONFIDENCE.test(text)) return safeFallback
    const numeric = Number(text)
    return Number.isFinite(numeric) ? Math.min(1, Math.max(0, numeric)) : safeFallback
  }
  return safeFallback
}

/* -------------------------------------------------------------------------- */
/* DDL                                                                         */
/* -------------------------------------------------------------------------- */

/**
 * v1 base schema: every table that existed before v0.8. `CREATE TABLE IF NOT
 * EXISTS` makes this safe to run against a legacy v1 database that only has a
 * subset of tables (adding the missing base tables, like the old constructor's
 * `db.exec(SCHEMA)` did).
 */
export const V1_DDL = `

CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS subjects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS source_envelopes (
  id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, trust TEXT NOT NULL, sensitivity TEXT NOT NULL,
  scope TEXT NOT NULL, expires_at INTEGER, created_at INTEGER NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, session_id TEXT, turn_id TEXT, seq INTEGER,
  kind TEXT NOT NULL, role TEXT, content TEXT NOT NULL, source_id TEXT, created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_episodes_subject_time ON episodes(subject_id, created_at);
CREATE INDEX IF NOT EXISTS idx_episodes_turn ON episodes(session_id, turn_id);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(episode_id UNINDEXED, content);

CREATE TABLE IF NOT EXISTS encoding_candidates (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
  source_ref TEXT, status TEXT NOT NULL DEFAULT 'candidate', confidence REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_candidates_status ON encoding_candidates(subject_id, status);

CREATE TABLE IF NOT EXISTS diary_entries (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, day TEXT NOT NULL, text TEXT NOT NULL,
  source_refs_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reflections (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, day TEXT NOT NULL, text TEXT NOT NULL,
  before_state TEXT, after_state TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS self_state_versions (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL,
  diff_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS relationships (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, target TEXT NOT NULL, summary TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS open_decisions (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, question TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  context TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]', wait_condition_json TEXT NOT NULL DEFAULT '{}',
  condition_status TEXT NOT NULL DEFAULT 'pending', review_at INTEGER, expected_outcome TEXT,
  action_ref TEXT, action_idempotency_key TEXT, result_ref TEXT, wake_id TEXT,
  provenance TEXT, expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS prospective_items (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, content TEXT NOT NULL, trigger_json TEXT NOT NULL,
  due_at INTEGER, status TEXT NOT NULL DEFAULT 'active', wake_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recall_traces (
  id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, cue_json TEXT NOT NULL DEFAULT '[]',
  candidate_ids_json TEXT NOT NULL DEFAULT '[]', selected_ids_json TEXT NOT NULL DEFAULT '[]',
  injected_ids_json TEXT NOT NULL DEFAULT '[]', reason TEXT, budget INTEGER, latency_ms INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wake_events (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, source TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, subject_id TEXT, event TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS genesis_records (
  subject_id TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, born_at INTEGER NOT NULL,
  created_by TEXT NOT NULL, host TEXT NOT NULL, model_provider TEXT, model_id TEXT, model_version TEXT,
  runtime_version TEXT, seed_version TEXT, seed_hash TEXT, initial_permissions_json TEXT NOT NULL DEFAULT '{}',
  backup_policy_json TEXT NOT NULL DEFAULT '{}', parent_id TEXT, generation INTEGER NOT NULL DEFAULT 0,
  record_hash TEXT NOT NULL, signature TEXT
);
CREATE TABLE IF NOT EXISTS identity_contracts (
  contract_id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', constitution_core_json TEXT NOT NULL DEFAULT '[]',
  must_keep_json TEXT NOT NULL DEFAULT '[]', may_change_json TEXT NOT NULL DEFAULT '[]',
  voice_and_name_json TEXT NOT NULL DEFAULT '{}', change_policy_json TEXT NOT NULL DEFAULT '{}',
  previous_version_hash TEXT, approved_by TEXT, audit_ref TEXT, contract_hash TEXT NOT NULL,
  signature TEXT, created_at INTEGER NOT NULL, UNIQUE(subject_id, version)
);
CREATE TABLE IF NOT EXISTS lifecycle_states (
  subject_id TEXT PRIMARY KEY, state TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1,
  last_transition_at INTEGER NOT NULL, last_transition_by TEXT NOT NULL,
  superseded_by TEXT, missing_segment TEXT, parent_id TEXT, write_authority TEXT NOT NULL,
  authorization_ref TEXT, interruption_notice TEXT
);
CREATE TABLE IF NOT EXISTS lifecycle_transitions (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
  epoch INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, authorization_ref TEXT, reason TEXT
);
CREATE TABLE IF NOT EXISTS subject_expressions (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, action TEXT NOT NULL, scope_json TEXT NOT NULL DEFAULT '{}',
  targets_json TEXT NOT NULL DEFAULT '[]', prompt_ref TEXT, requested_at INTEGER NOT NULL, requested_by TEXT,
  reason TEXT, subject_expression TEXT NOT NULL, raw_response_ref TEXT, responded_at INTEGER,
  channel TEXT, expires_at INTEGER, revoked_at INTEGER, audit_ref TEXT
);
CREATE TABLE IF NOT EXISTS owner_authorizations (
  authorization_id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, action TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}', targets_json TEXT NOT NULL DEFAULT '[]',
  granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL, grantor_session_ref TEXT, grantor_epoch INTEGER,
  expires_at INTEGER, revoked_at INTEGER, expression_ref TEXT, decision_code TEXT NOT NULL,
  decision_note TEXT, constraints_json TEXT NOT NULL DEFAULT '{}', idempotency_key TEXT,
  audit_ref TEXT
);
CREATE TABLE IF NOT EXISTS sandbox_items (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', due_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS habit_patterns (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, cue TEXT NOT NULL, action TEXT NOT NULL,
  result TEXT, strength REAL NOT NULL DEFAULT 0.5, use_count INTEGER NOT NULL DEFAULT 1,
  last_used_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS episode_corrections (
  id TEXT PRIMARY KEY, episode_id TEXT NOT NULL, old_content TEXT NOT NULL, new_content TEXT NOT NULL,
  reason TEXT, corrected_by TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS state_versions (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
  version INTEGER NOT NULL, diff_json TEXT NOT NULL DEFAULT '{}', source_ref TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS wake_queue (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, wake_id TEXT, status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS consolidation_retries (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 1, last_error TEXT, candidate_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_attempt_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_consolidation_retries_status ON consolidation_retries(subject_id, status);

`

/** v2: the 11 columns added to open_decisions after the first release. */
export const OPEN_DECISION_ADDED_COLUMNS = Object.freeze([
  ['options_json', "TEXT NOT NULL DEFAULT '[]'"], ['wait_condition_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['condition_status', "TEXT NOT NULL DEFAULT 'pending'"], ['review_at', 'INTEGER'],
  ['expected_outcome', 'TEXT'], ['action_ref', 'TEXT'], ['action_idempotency_key', 'TEXT'],
  ['result_ref', 'TEXT'], ['wake_id', 'TEXT'], ['provenance', 'TEXT'], ['expires_at', 'INTEGER'],
])

/** v4 DDL (实现文档 v0.8 §2). All fields, including the "v4-within-v4" additions. */
export const V4_DDL = `
CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  tier TEXT NOT NULL DEFAULT 'standard',
  derivation TEXT NOT NULL DEFAULT 'direct',
  injectable INTEGER NOT NULL DEFAULT 1,
  confidence REAL NOT NULL DEFAULT 0,
  importance REAL NOT NULL DEFAULT 0.5,
  strength REAL NOT NULL DEFAULT 1,
  recall_count INTEGER NOT NULL DEFAULT 0,
  unique_query_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at INTEGER,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  source_envelope_id TEXT,
  supersedes_json TEXT NOT NULL DEFAULT '[]',
  superseded_by TEXT,
  merged_into TEXT,
  valid_from INTEGER,
  valid_to INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entries_subject_status ON memory_entries(subject_id, status);
CREATE INDEX IF NOT EXISTS idx_entries_hash ON memory_entries(subject_id, content_hash);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_entries_fts USING fts5(entry_id UNINDEXED, content_tokens);

CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts_tokens USING fts5(episode_id UNINDEXED, content_tokens);

CREATE TABLE IF NOT EXISTS embeddings (
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  normalize INTEGER NOT NULL DEFAULT 1,
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_type, owner_id, model)
);
CREATE INDEX IF NOT EXISTS idx_embeddings_model ON embeddings(model, dim);

CREATE TABLE IF NOT EXISTS embedding_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  model_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  metric TEXT NOT NULL DEFAULT 'cosine',
  normalize INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'ready',
  total_rows INTEGER NOT NULL DEFAULT 0,
  embedded_rows INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sleep_runs (
  run_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  run_key TEXT,
  status TEXT NOT NULL,
  window_start INTEGER,
  window_end INTEGER,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  watermark_before INTEGER,
  watermark_after INTEGER,
  old_ids_json TEXT NOT NULL DEFAULT '[]',
  new_ids_json TEXT NOT NULL DEFAULT '[]',
  model_attempts_json TEXT NOT NULL DEFAULT '[]',
  conflicts_json TEXT NOT NULL DEFAULT '[]',
  phases_json TEXT NOT NULL DEFAULT '{}',
  input_json TEXT NOT NULL DEFAULT '{}',
  gates_json TEXT NOT NULL DEFAULT '{}',
  decisions_json TEXT NOT NULL DEFAULT '{}',
  rejected_json TEXT NOT NULL DEFAULT '{}',
  proposed_merges_json TEXT NOT NULL DEFAULT '[]',
  preimage_id TEXT,
  before_count INTEGER,
  after_count INTEGER,
  loss_fraction REAL,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  lease_epoch INTEGER,
  budget_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_sleep_runs_subject_time ON sleep_runs(subject_id, started_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sleep_runs_run_key ON sleep_runs(run_key);

CREATE TABLE IF NOT EXISTS sleep_preimages (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  run_id TEXT,
  scope TEXT NOT NULL,
  old_ids_json TEXT NOT NULL DEFAULT '[]',
  new_ids_json TEXT NOT NULL DEFAULT '[]',
  versions_json TEXT NOT NULL DEFAULT '{}',
  watermark_json TEXT NOT NULL DEFAULT '{}',
  cursor_json TEXT NOT NULL DEFAULT '{}',
  snapshot_json TEXT NOT NULL,
  entry_count INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS sleep_watermarks (
  subject_id TEXT PRIMARY KEY,
  last_run_id TEXT,
  last_success_at INTEGER,
  watermark_ts INTEGER,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
`

/** Required v4 tables and their complete column sets (post-check). */
export const V4_REQUIRED_COLUMNS = Object.freeze({
  memory_entries: Object.freeze([
    'id', 'subject_id', 'kind', 'content', 'content_hash', 'status', 'tier', 'derivation', 'injectable',
    'confidence', 'importance', 'strength', 'recall_count', 'unique_query_count', 'last_recalled_at',
    'evidence_refs_json', 'source_envelope_id', 'supersedes_json', 'superseded_by', 'merged_into',
    'valid_from', 'valid_to', 'version', 'created_at', 'updated_at',
  ]),
  embeddings: Object.freeze([
    'owner_type', 'owner_id', 'model', 'dim', 'normalize', 'content_hash', 'vector', 'created_at',
  ]),
  embedding_meta: Object.freeze([
    'id', 'model_id', 'dim', 'metric', 'normalize', 'status', 'total_rows', 'embedded_rows', 'last_error', 'updated_at',
  ]),
  sleep_runs: Object.freeze([
    'run_id', 'subject_id', 'epoch', 'run_key', 'status', 'window_start', 'window_end', 'cursor_json',
    'watermark_before', 'watermark_after', 'old_ids_json', 'new_ids_json', 'model_attempts_json', 'conflicts_json',
    'phases_json', 'input_json', 'gates_json', 'decisions_json', 'rejected_json', 'preimage_id', 'before_count',
    'proposed_merges_json', 'after_count', 'loss_fraction', 'fallback_used', 'lease_epoch', 'budget_json', 'started_at',
    'finished_at', 'error',
  ]),
  sleep_preimages: Object.freeze([
    'id', 'subject_id', 'run_id', 'scope', 'old_ids_json', 'new_ids_json', 'versions_json', 'watermark_json',
    'cursor_json', 'snapshot_json', 'entry_count', 'sha256', 'created_at', 'expires_at',
  ]),
  sleep_watermarks: Object.freeze([
    'subject_id', 'last_run_id', 'last_success_at', 'watermark_ts', 'cursor_json', 'updated_at',
  ]),
})

export const V4_FTS_TABLES = Object.freeze({
  memory_entries_fts: Object.freeze(['entry_id', 'content_tokens']),
  episodes_fts_tokens: Object.freeze(['episode_id', 'content_tokens']),
})

export const V4_REQUIRED_INDEXES = Object.freeze([
  'idx_entries_subject_status', 'idx_entries_hash', 'idx_embeddings_model',
  'idx_sleep_runs_subject_time', 'idx_sleep_runs_run_key',
])

/* -------------------------------------------------------------------------- */
/* v5 DDL (设计 v0.9 §8.1): process runner minimal set + live memory layers   */
/* -------------------------------------------------------------------------- */

/**
 * v5 new tables and their indexes. `CREATE ... IF NOT EXISTS` keeps the step
 * idempotent when it is re-entered after a partial manual repair.
 */
export const V5_NEW_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS process_runs (
  id TEXT PRIMARY KEY, run_key TEXT NOT NULL, process TEXT NOT NULL, subject_id TEXT NOT NULL,
  trigger TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL,
  window_start INTEGER, window_end INTEGER, input_count INTEGER NOT NULL DEFAULT 0,
  input_json TEXT NOT NULL DEFAULT '{}', output_count INTEGER NOT NULL DEFAULT 0,
  output_json TEXT NOT NULL DEFAULT '{}', gates_json TEXT NOT NULL DEFAULT '{}',
  lease_epoch INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_process_runs_key ON process_runs(run_key);
CREATE INDEX IF NOT EXISTS idx_process_runs_proc_time ON process_runs(process, subject_id, started_at);

CREATE TABLE IF NOT EXISTS process_queue (
  id TEXT PRIMARY KEY, process TEXT NOT NULL, subject_id TEXT NOT NULL, item_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}', due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_process_queue_item ON process_queue(process, subject_id, item_key);
CREATE INDEX IF NOT EXISTS idx_process_queue_due ON process_queue(process, status, due_at);

CREATE TABLE IF NOT EXISTS process_state (
  process TEXT NOT NULL, subject_id TEXT NOT NULL, cursor_json TEXT NOT NULL DEFAULT '{}',
  last_run_at INTEGER, last_status TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0, paused_reason TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (process, subject_id)
);

CREATE TABLE IF NOT EXISTS affect_markers (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, kind TEXT NOT NULL,
  intensity REAL NOT NULL, half_life_hours REAL NOT NULL DEFAULT 12,
  cause_summary TEXT NOT NULL, evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_affect_subject ON affect_markers(subject_id, state, expires_at);

CREATE TABLE IF NOT EXISTS relationship_evidence (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, relationship_id TEXT NOT NULL,
  evidence_kind TEXT NOT NULL, evidence_ref TEXT NOT NULL, source_key TEXT NOT NULL,
  polarity TEXT NOT NULL DEFAULT 'support', excerpt_hash TEXT,
  observed_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rel_evidence_ref ON relationship_evidence(relationship_id, evidence_ref);
CREATE INDEX IF NOT EXISTS idx_rel_evidence_src ON relationship_evidence(relationship_id, source_key, state);
`

/**
 * v5 columns added to existing tables. `ensureV5Ddl` checks `columnsOf` first
 * so an ALTER is never issued twice (SQLite has no ADD COLUMN IF NOT EXISTS).
 */
export const V5_ADDED_COLUMNS = Object.freeze({
  memory_entries: Object.freeze([
    ['usage_signal_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_usage_signal_at', 'INTEGER'],
    ['usage_score', 'REAL NOT NULL DEFAULT 0'],
  ]),
  relationships: Object.freeze([
    ['evidence_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['review_needed', 'INTEGER NOT NULL DEFAULT 0'],
    ['review_note', 'TEXT'],
    ['version', 'INTEGER NOT NULL DEFAULT 1'],
  ]),
  habit_patterns: Object.freeze([
    ['success_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['failure_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['corrected_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_outcome', 'TEXT'],
    ['last_outcome_at', 'INTEGER'],
    ['updated_at', 'INTEGER'],
  ]),
  self_state_versions: Object.freeze([
    ['layer', "TEXT NOT NULL DEFAULT 'narrative'"],
    ['source', 'TEXT'],
    ['evidence_refs_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['expires_at', 'INTEGER'],
  ]),
})

/** Required v5 columns (new tables complete; existing tables: the v5 additions). */
export const V5_REQUIRED_TABLES = Object.freeze([
  'process_runs', 'process_queue', 'process_state', 'affect_markers', 'relationship_evidence',
])

export const V5_REQUIRED_COLUMNS = Object.freeze({
  process_runs: Object.freeze([
    'id', 'run_key', 'process', 'subject_id', 'trigger', 'epoch', 'status', 'window_start', 'window_end',
    'input_count', 'input_json', 'output_count', 'output_json', 'gates_json', 'lease_epoch', 'attempts',
    'started_at', 'finished_at', 'error',
  ]),
  process_queue: Object.freeze([
    'id', 'process', 'subject_id', 'item_key', 'payload_json', 'due_at', 'status', 'attempts',
    'claimed_at', 'created_at', 'updated_at',
  ]),
  process_state: Object.freeze([
    'process', 'subject_id', 'cursor_json', 'last_run_at', 'last_status', 'consecutive_failures',
    'paused', 'paused_reason', 'updated_at',
  ]),
  affect_markers: Object.freeze([
    'id', 'subject_id', 'kind', 'intensity', 'half_life_hours', 'cause_summary',
    'evidence_refs_json', 'state', 'created_at', 'expires_at',
  ]),
  relationship_evidence: Object.freeze([
    'id', 'subject_id', 'relationship_id', 'evidence_kind', 'evidence_ref', 'source_key',
    'polarity', 'excerpt_hash', 'observed_at', 'state', 'created_at',
  ]),
  memory_entries: Object.freeze(['usage_signal_count', 'last_usage_signal_at', 'usage_score']),
  relationships: Object.freeze(['evidence_count', 'review_needed', 'review_note', 'version']),
  habit_patterns: Object.freeze([
    'success_count', 'failure_count', 'corrected_count', 'last_outcome', 'last_outcome_at', 'updated_at',
  ]),
  self_state_versions: Object.freeze(['layer', 'source', 'evidence_refs_json', 'expires_at']),
})

export const V5_REQUIRED_INDEXES = Object.freeze([
  'idx_process_runs_key', 'idx_process_runs_proc_time',
  'idx_process_queue_item', 'idx_process_queue_due',
  'idx_affect_subject', 'idx_rel_evidence_ref', 'idx_rel_evidence_src', 'idx_self_state_layer',
])

/**
 * Idempotent v5 DDL: create missing tables/indexes first, then inspect each
 * existing table and ALTER only the columns it does not have yet.
 */
export function ensureV5Ddl(db) {
  db.exec(V5_NEW_TABLES_DDL)
  for (const [table, columns] of Object.entries(V5_ADDED_COLUMNS)) {
    const existing = columnsOf(db, table)
    for (const [name, definition] of columns) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
    }
  }
  // The layer index depends on the `layer` column added just above.
  db.exec('CREATE INDEX IF NOT EXISTS idx_self_state_layer ON self_state_versions(subject_id, layer, version)')
}

/* -------------------------------------------------------------------------- */
/* v6 (v1.0 NFR-19/NFR-23): context / documents / graph                       */
/* -------------------------------------------------------------------------- */

/**
 * v6 new tables (15): context activation, documents, graph. Column order,
 * CHECK constraints and unique/partial-unique keys follow design v1.0 §3.1,
 * §3.8 and implementation v1.0 §2.2. No existing table gains a column and
 * `memory_entries` core columns are untouched.
 */
export const V6_NEW_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS context_tags (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('memory_entry','episode','entity')),
  owner_id TEXT NOT NULL,
  dim TEXT NOT NULL CHECK(dim IN ('topic','entity','scene','state','time_band')),
  value TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('owner','rule','process','import')),
  confidence REAL NOT NULL DEFAULT 1.0,
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','retired')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(owner_kind, owner_id, dim, value)
);
CREATE INDEX IF NOT EXISTS idx_context_tags_owner ON context_tags(owner_kind, owner_id, state);
CREATE INDEX IF NOT EXISTS idx_context_tags_subject ON context_tags(subject_id, dim, value, state);

CREATE TABLE IF NOT EXISTS context_vocab (
  subject_id TEXT NOT NULL, dim TEXT NOT NULL, value TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  weight_multiplier REAL NOT NULL DEFAULT 1.0 CHECK(weight_multiplier >= 0 AND weight_multiplier <= 1),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(subject_id, dim, value)
);

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  UNIQUE(subject_id, name)
);

CREATE TABLE IF NOT EXISTS item_groups (
  group_id TEXT NOT NULL, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(group_id, owner_kind, owner_id)
);
CREATE INDEX IF NOT EXISTS idx_item_groups_owner ON item_groups(owner_kind, owner_id);

CREATE TABLE IF NOT EXISTS recall_guards (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
  policy TEXT NOT NULL CHECK(policy IN ('never_mention','private')), reason TEXT, authorization_ref TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_guard_target ON recall_guards(target_kind, target_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_recall_guards_subject ON recall_guards(subject_id, revoked_at);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, group_id TEXT,
  title TEXT NOT NULL, slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','archived')),
  current_version INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  origin_type TEXT NOT NULL CHECK(origin_type IN ('user_direct','agent_derived','model_inference','external_untrusted','third_party_sensitive','system')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER,
  UNIQUE(subject_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_documents_subject_status ON documents(subject_id, status);

CREATE TABLE IF NOT EXISTS document_versions (
  document_id TEXT NOT NULL, version INTEGER NOT NULL, content_md TEXT NOT NULL,
  author TEXT NOT NULL CHECK(author IN ('owner','agent_proposal','import')),
  origin_type TEXT NOT NULL, source_envelope_id TEXT, reason TEXT,
  content_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(document_id, version)
);

CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(document_id UNINDEXED, content_tokens);

CREATE TABLE IF NOT EXISTS document_proposals (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, document_id TEXT, base_version INTEGER,
  title TEXT, content_md TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','accepted','rejected')),
  origin_type TEXT NOT NULL, trust_level TEXT NOT NULL, author_ref TEXT, reason TEXT,
  created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_document_proposals_doc_status ON document_proposals(document_id, status);

CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('person','thing','place','event','project','topic','org')),
  canonical_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','confirmed','merged','archived')),
  merged_into TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entities_subject_status ON entities(subject_id, status);

CREATE TABLE IF NOT EXISTS entity_aliases (
  subject_id TEXT NOT NULL, alias TEXT NOT NULL, entity_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(subject_id, alias, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_alias ON entity_aliases(subject_id, alias);

CREATE TABLE IF NOT EXISTS relations (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL,
  from_entity_id TEXT NOT NULL, to_entity_id TEXT NOT NULL, kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','confirmed','rejected','invalidated')),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]', confidence REAL NOT NULL DEFAULT 0,
  origin_type TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  invalidated_at INTEGER, invalidated_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_relations_subject_status ON relations(subject_id, status);
CREATE INDEX IF NOT EXISTS idx_relations_from ON relations(from_entity_id);
CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(to_entity_id);

CREATE TABLE IF NOT EXISTS relation_evidence (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, relation_id TEXT NOT NULL,
  evidence_kind TEXT NOT NULL, evidence_ref TEXT NOT NULL, source_key TEXT NOT NULL,
  excerpt_hash TEXT, observed_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL, UNIQUE(relation_id, evidence_ref)
);
CREATE INDEX IF NOT EXISTS idx_relation_evidence_rel_state ON relation_evidence(relation_id, state);
CREATE INDEX IF NOT EXISTS idx_relation_evidence_ref ON relation_evidence(evidence_ref);

CREATE TABLE IF NOT EXISTS graph_extraction_candidates (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, run_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('entity','relation','merge')),
  payload_json TEXT NOT NULL, evidence_refs_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','accepted','rejected')),
  model TEXT, prompt_hash TEXT,
  origin_type TEXT NOT NULL DEFAULT 'model_inference', trust_level TEXT NOT NULL DEFAULT 'derived',
  created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_graph_candidates_subject_status ON graph_extraction_candidates(subject_id, status);
CREATE INDEX IF NOT EXISTS idx_graph_candidates_run ON graph_extraction_candidates(run_id);

CREATE TABLE IF NOT EXISTS graph_extraction_runs (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, run_key TEXT NOT NULL UNIQUE,
  model TEXT, budget_scope TEXT, tokens INTEGER, egress_ref TEXT,
  status TEXT NOT NULL, trigger TEXT,
  started_at INTEGER NOT NULL, finished_at INTEGER, error TEXT
);
CREATE INDEX IF NOT EXISTS idx_graph_runs_subject_started ON graph_extraction_runs(subject_id, started_at);
`

/**
 * v6 adds no columns to existing tables; the map and the `columnsOf` guard in
 * `ensureV6Ddl` keep the v5 idempotency pattern for future v6.x additions.
 */
export const V6_ADDED_COLUMNS = Object.freeze({})

export const V6_REQUIRED_TABLES = Object.freeze([
  'context_tags', 'context_vocab', 'groups', 'item_groups', 'recall_guards',
  'documents', 'document_versions', 'documents_fts', 'document_proposals',
  'entities', 'entity_aliases', 'relations', 'relation_evidence',
  'graph_extraction_candidates', 'graph_extraction_runs',
])

export const V6_REQUIRED_COLUMNS = Object.freeze({
  context_tags: Object.freeze([
    'id', 'subject_id', 'owner_kind', 'owner_id', 'dim', 'value', 'source', 'confidence', 'state',
    'created_at', 'updated_at',
  ]),
  context_vocab: Object.freeze([
    'subject_id', 'dim', 'value', 'aliases_json', 'weight_multiplier', 'created_at', 'updated_at',
  ]),
  groups: Object.freeze(['id', 'subject_id', 'name', 'sort_order', 'created_at']),
  item_groups: Object.freeze(['group_id', 'owner_kind', 'owner_id', 'created_at']),
  recall_guards: Object.freeze([
    'id', 'subject_id', 'target_kind', 'target_id', 'policy', 'reason', 'authorization_ref',
    'created_at', 'updated_at', 'revoked_at',
  ]),
  documents: Object.freeze([
    'id', 'subject_id', 'group_id', 'title', 'slug', 'status', 'current_version', 'content_hash',
    'origin_type', 'created_at', 'updated_at', 'archived_at',
  ]),
  document_versions: Object.freeze([
    'document_id', 'version', 'content_md', 'author', 'origin_type', 'source_envelope_id', 'reason',
    'content_hash', 'created_at',
  ]),
  documents_fts: Object.freeze(['document_id', 'content_tokens']),
  document_proposals: Object.freeze([
    'id', 'subject_id', 'document_id', 'base_version', 'title', 'content_md', 'status', 'origin_type',
    'trust_level', 'author_ref', 'reason', 'created_at', 'decided_at', 'decided_by',
  ]),
  entities: Object.freeze([
    'id', 'subject_id', 'type', 'canonical_name', 'status', 'merged_into', 'created_at', 'updated_at',
  ]),
  entity_aliases: Object.freeze(['subject_id', 'alias', 'entity_id', 'created_at']),
  relations: Object.freeze([
    'id', 'subject_id', 'from_entity_id', 'to_entity_id', 'kind', 'status', 'evidence_refs_json',
    'confidence', 'origin_type', 'created_at', 'updated_at', 'invalidated_at', 'invalidated_reason',
  ]),
  relation_evidence: Object.freeze([
    'id', 'subject_id', 'relation_id', 'evidence_kind', 'evidence_ref', 'source_key', 'excerpt_hash',
    'observed_at', 'state', 'created_at',
  ]),
  graph_extraction_candidates: Object.freeze([
    'id', 'subject_id', 'run_id', 'kind', 'payload_json', 'evidence_refs_json', 'status', 'model',
    'prompt_hash', 'origin_type', 'trust_level', 'created_at', 'decided_at', 'decided_by', 'reason',
  ]),
  graph_extraction_runs: Object.freeze([
    'id', 'subject_id', 'run_key', 'model', 'budget_scope', 'tokens', 'egress_ref', 'status', 'trigger',
    'started_at', 'finished_at', 'error',
  ]),
})

export const V6_REQUIRED_INDEXES = Object.freeze([
  'idx_context_tags_owner', 'idx_context_tags_subject', 'idx_item_groups_owner',
  'idx_guard_target', 'idx_recall_guards_subject',
  'idx_documents_subject_status', 'idx_document_proposals_doc_status',
  'idx_entities_subject_status', 'idx_entity_aliases_alias',
  'idx_relations_subject_status', 'idx_relations_from', 'idx_relations_to',
  'idx_relation_evidence_rel_state', 'idx_relation_evidence_ref',
  'idx_graph_candidates_subject_status', 'idx_graph_candidates_run',
  'idx_graph_runs_subject_started',
])

/**
 * Idempotent v6 DDL: every statement is `IF NOT EXISTS`; any future added
 * column goes through the `columnsOf` guard so SQLite never sees a duplicate
 * ALTER (same shape as ensureV5Ddl).
 */
export function ensureV6Ddl(db) {
  db.exec(V6_NEW_TABLES_DDL)
  for (const [table, columns] of Object.entries(V6_ADDED_COLUMNS)) {
    const existing = columnsOf(db, table)
    for (const [name, definition] of columns) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
    }
  }
}

/* v7 (v2.5.0): initiatives — 主动性 v1（它想说的话）                            */
/* -------------------------------------------------------------------------- */

export const V7_NEW_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS initiatives (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'speak',
  content TEXT NOT NULL, reason TEXT, source TEXT NOT NULL DEFAULT 'owner', source_ref TEXT,
  status TEXT NOT NULL DEFAULT 'proposed', created_at INTEGER NOT NULL,
  decided_at INTEGER, used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_initiatives_subject_status ON initiatives(subject_id, status);
`

export function ensureV7Ddl(db) {
  db.exec(V7_NEW_TABLES_DDL)
}

/* v8 (v2.9.0): identity proposals — 身份契约自提议（草案 → owner 批准）           */
/* -------------------------------------------------------------------------- */

export const V8_NEW_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS identity_proposals (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, draft_json TEXT NOT NULL,
  summary TEXT NOT NULL, rationale TEXT, status TEXT NOT NULL DEFAULT 'proposed',
  created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, applied_contract_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_identity_proposals_subject ON identity_proposals(subject_id, status);
`

export function ensureV8Ddl(db) {
  db.exec(V8_NEW_TABLES_DDL)
}

/* -------------------------------------------------------------------------- */
/* v9 (v2.35.0): people — 人物档案（谁在跟它说话；owner 标记）                    */
/* -------------------------------------------------------------------------- */

export const V9_NEW_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, external_id TEXT,
  display_name TEXT NOT NULL, alias TEXT, relation TEXT, weight INTEGER,
  note TEXT, is_owner INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_people_subject_external ON people(subject_id, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_people_owner ON people(subject_id) WHERE is_owner = 1;
CREATE INDEX IF NOT EXISTS idx_people_subject ON people(subject_id);
`

export function ensureV9Ddl(db) {
  db.exec(V9_NEW_TABLES_DDL)
}

/* -------------------------------------------------------------------------- */
/* v10 (v2.39.0): people 两段化 — static_note（稳定）/ dynamic_note（近期）      */
/* -------------------------------------------------------------------------- */

export function ensureV10Ddl(db) {
  const have = columnsOf(db, 'people')
  if (!have.has('static_note')) db.exec('ALTER TABLE people ADD COLUMN static_note TEXT')
  if (!have.has('dynamic_note')) db.exec('ALTER TABLE people ADD COLUMN dynamic_note TEXT')
}

/* -------------------------------------------------------------------------- */
/* v11 (v2.40.0): people 自动权重三列 + mood_states（心情 core/scene 分层）       */
/* -------------------------------------------------------------------------- */

export const V11_NEW_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS mood_states (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  layer TEXT NOT NULL CHECK (layer IN ('core', 'scene')),
  kind TEXT NOT NULL,
  intensity REAL NOT NULL,
  half_life_min INTEGER NOT NULL,
  session_id TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mood_states_subject ON mood_states(subject_id, layer);
CREATE INDEX IF NOT EXISTS idx_mood_states_session ON mood_states(subject_id, session_id);
`

/** v2.40.0: people + weight_source / weight_parts_json / weight_updated_at；新表 mood_states（幂等）。 */
export function ensureV11Ddl(db) {
  const have = columnsOf(db, 'people')
  if (!have.has('weight_source')) db.exec('ALTER TABLE people ADD COLUMN weight_source TEXT')
  if (!have.has('weight_parts_json')) db.exec('ALTER TABLE people ADD COLUMN weight_parts_json TEXT')
  if (!have.has('weight_updated_at')) db.exec('ALTER TABLE people ADD COLUMN weight_updated_at INTEGER')
  db.exec(V11_NEW_TABLES_DDL)
}

/* -------------------------------------------------------------------------- */
/* v12 (v2.41.0): relationship_events（D4 关系事件账本） + affect_markers.target   */
/* -------------------------------------------------------------------------- */

export const V12_NEW_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS relationship_events (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  person_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  delta INTEGER NOT NULL,
  evidence_ref TEXT NOT NULL DEFAULT '',
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_relationship_events_dedupe
  ON relationship_events(subject_id, person_id, kind, day, evidence_ref);
CREATE INDEX IF NOT EXISTS idx_relationship_events_person
  ON relationship_events(subject_id, person_id, day);
`

/** v2.41.0: 新表 relationship_events；affect_markers 加 target（bot|self|other，可空）。 */
export function ensureV12Ddl(db) {
  db.exec(V12_NEW_TABLES_DDL)
  const have = columnsOf(db, 'affect_markers')
  if (!have.has('target')) db.exec('ALTER TABLE affect_markers ADD COLUMN target TEXT')
}

/* -------------------------------------------------------------------------- */
/* v13 (v2.46.0): people.last_seen_at（最近一次见到的时间）                     */
/* -------------------------------------------------------------------------- */

/** v2.46.0: people 加 last_seen_at（初遇自动建档 touch / 遗忘阈值锚点，可空）。 */
export function ensureV13Ddl(db) {
  const have = columnsOf(db, 'people')
  if (!have.has('last_seen_at')) db.exec('ALTER TABLE people ADD COLUMN last_seen_at INTEGER')
}

/* -------------------------------------------------------------------------- */
/* v14 (v2.48.0): entities.type 扩到 7 类（thing/place/event 新增）            */
/* -------------------------------------------------------------------------- */

/**
 * v2.48.0：entities.type 的 CHECK 约束扩到 7 类。SQLite 不能改 CHECK，只能
 * 重建表（新建→拷贝→删旧→改名→重建索引）。关系表按 id 引用、没有外键约束。
 */
export function ensureV14Ddl(db) {
  const sql = tableSql(db, 'entities')
  if (!sql || sql.includes("'thing'")) return
  db.exec(`
    CREATE TABLE entities_v14 (
      id TEXT PRIMARY KEY, subject_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('person','thing','place','event','project','topic','org')),
      canonical_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','confirmed','merged','archived')),
      merged_into TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    INSERT INTO entities_v14 (id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at)
      SELECT id, subject_id, type, canonical_name, status, merged_into, created_at, updated_at FROM entities;
    DROP TABLE entities;
    ALTER TABLE entities_v14 RENAME TO entities;
    CREATE INDEX IF NOT EXISTS idx_entities_subject_status ON entities(subject_id, status);
  `)
}

/* -------------------------------------------------------------------------- */
/* v15 (v2.50.0): episode_gists（回忆分层：原始记录 + 总结/经验）              */
/* -------------------------------------------------------------------------- */

/**
 * v2.50.0：episode_gists —— 一条 episode 的「总结/经验」层（回忆时按问句
 * 的粒度选择带原文还是带 gist）。kind: summary | lesson | other；同一
 * (subject, episode, kind) 只留一条（ON CONFLICT 更新文本）。
 */
export function ensureV15Ddl(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS episode_gists (
      id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('summary','lesson','other')),
      text TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.5,
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','retired')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_episode_gists_episode_kind
      ON episode_gists(subject_id, episode_id, kind);
    CREATE INDEX IF NOT EXISTS idx_episode_gists_subject_episode
      ON episode_gists(subject_id, episode_id, status);
  `)
}

/* -------------------------------------------------------------------------- */
/* v16 (v2.58.0): session_memory_modes（会话级记忆档位：长期/工作经验/全部）    */
/* -------------------------------------------------------------------------- */

/**
 * v2.58.0：session_memory_modes —— 每个会话窗口自己选这一档允许哪类记忆进
 * <life-recall>。mode: long（长期记忆：memory_entries+episodes 原文）/ work
 * （工作经验记忆：只用 gist 层）/ all（全部，默认）。没有行 = 默认 all（不写
 * 默认行）。PK (subject_id, session_id)。
 */
export function ensureV16Ddl(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_memory_modes (
      id TEXT PRIMARY KEY,
      subject_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'all' CHECK(mode IN ('long','work','all')),
      source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','default')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_memory_modes_subject_session
      ON session_memory_modes(subject_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_session_memory_modes_subject_updated
      ON session_memory_modes(subject_id, updated_at);
  `)
}

/* -------------------------------------------------------------------------- */
/* v17 (v2.63.0): people.external_ids_json（额外外部 ID：QQ 号 + openid 并存）  */
/* -------------------------------------------------------------------------- */

/**
 * v2.63.0：people.external_ids_json —— 主 external_id 之外的额外外部 ID
 * （JSON 字符串数组，默认 '[]'）。例如 QQ 号 1336… 作主 ID，QQ 机器人
 * openid 作额外 ID，两边都能认出同一个人。
 */
export function ensureV17Ddl(db) {
  const have = columnsOf(db, 'people')
  if (!have.has('external_ids_json')) {
    db.exec("ALTER TABLE people ADD COLUMN external_ids_json TEXT NOT NULL DEFAULT '[]'")
  }
}

/* -------------------------------------------------------------------------- */
/* v18 (v2.68.0): people.band_key（关系档位账本；迟滞落档结果）                 */
/* -------------------------------------------------------------------------- */

/**
 * v2.68.0：people.band_key —— 关系档位账本（迟滞落档的结果，展示层不改它）。
 * 迁移时把旧行按当前 weight 落档写入（weight NULL → 默认 50 亲近档）。
 */
export function ensureV18Ddl(db) {
  const have = columnsOf(db, 'people')
  if (have.has('band_key')) return
  db.exec('ALTER TABLE people ADD COLUMN band_key TEXT')
  try {
    const rows = db.prepare('SELECT id, subject_id, weight FROM people').all()
    const upd = db.prepare('UPDATE people SET band_key = ? WHERE subject_id = ? AND id = ?')
    for (const row of rows) {
      const w = row.weight === null || row.weight === undefined ? DEFAULT_WEIGHT : Number(row.weight)
      upd.run(bandForWeight(w).id, row.subject_id, row.id)
    }
  } catch { /* best effort backfill */ }
}

/* -------------------------------------------------------------------------- */
/* v19 (v2.69.0): people_interaction_states + relationship_events.content_hash   */
/* -------------------------------------------------------------------------- */

/**
 * v2.69.0：短期互动状态/边界罚分表（schema v19）+ 关系事件内容哈希列（同内容去重）。
 * 幂等：表 IF NOT EXISTS；列先查再 ALTER；索引 IF NOT EXISTS。
 */
export function ensureV19Ddl(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS people_interaction_states (
    subject_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    band TEXT NOT NULL DEFAULT 'relaxed',
    load REAL NOT NULL DEFAULT 0,
    peak_intensity REAL NOT NULL DEFAULT 0,
    polarity INTEGER NOT NULL DEFAULT 0,
    half_life_min REAL NOT NULL DEFAULT 60,
    decay_started_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    boundary_points REAL NOT NULL DEFAULT 0,
    boundary_level TEXT NOT NULL DEFAULT '',
    boundary_cold_until INTEGER NOT NULL DEFAULT 0,
    boundary_last_at INTEGER NOT NULL DEFAULT 0,
    boundary_apology_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (subject_id, person_id)
  )`)
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_people_interaction_states_subject ON people_interaction_states(subject_id)')
  } catch { /* best effort */ }
  const evCols = columnsOf(db, 'relationship_events')
  if (!evCols.has('content_hash')) {
    try { db.exec('ALTER TABLE relationship_events ADD COLUMN content_hash TEXT') } catch { /* best effort */ }
  }
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_relationship_events_content ON relationship_events(subject_id, person_id, kind, day, content_hash)')
  } catch { /* best effort */ }
}

/* -------------------------------------------------------------------------- */
/* Small introspection helpers                                                 */
/* -------------------------------------------------------------------------- */

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function indexExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = ?").get(name))
}

function tableSql(db, name) {
  return db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql ?? null
}

function columnsOf(db, table) {
  try { return new Set(db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((row) => row.name)) }
  catch { return new Set() }
}

/** Current schema version (0 = unversioned/empty database). */
export function getSchemaVersion(db) {
  if (!tableExists(db, 'schema_migrations')) return 0
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get()
  return Number(row?.v ?? 0)
}

function versionHistory(db) {
  if (!tableExists(db, 'schema_migrations')) return []
  return db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => Number(row.version))
}

function integrityOf(db) {
  const rows = db.prepare('PRAGMA integrity_check').all()
  const messages = rows.map((row) => row.integrity_check)
  return rows.length === 1 && messages[0] === 'ok' ? { ok: true, result: 'ok' } : { ok: false, result: messages.slice(0, 3).join(' | ') || 'unknown' }
}

/* -------------------------------------------------------------------------- */
/* Pre / post checks                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Pre-migration check. Legal starting points are v0 (fresh/unversioned) and
 * v1–v3; v4 is legal only as a no-op target. Unknown/future versions, gaps in
 * the recorded history and a failed `PRAGMA integrity_check` refuse to proceed.
 */
export function preMigrationCheck(db, { targetVersion = CURRENT_SCHEMA_VERSION } = {}) {
  const errors = []
  const warnings = []
  if (!db || typeof db.prepare !== 'function') {
    return { ok: false, errors: ['database handle required'], warnings, fromVersion: null, targetVersion, integrity: null }
  }
  let integrity = null
  try { integrity = integrityOf(db) } catch (error) { errors.push(`integrity_check failed: ${error?.message ?? error}`) }
  if (integrity && !integrity.ok) errors.push(`integrity_check not ok: ${integrity.result}`)

  let fromVersion = null
  try {
    const history = versionHistory(db)
    fromVersion = history.length > 0 ? history[history.length - 1] : 0
    if (history.length > 0) {
      for (let expected = 1; expected <= fromVersion; expected += 1) {
        if (!history.includes(expected)) { errors.push(`schema_migrations history has a gap: missing version ${expected}`); break }
      }
    }
    if (!Number.isInteger(fromVersion) || fromVersion < 0) {
      errors.push(`invalid schema version: ${fromVersion}`)
    } else if (fromVersion > CURRENT_SCHEMA_VERSION) {
      errors.push(`unknown/future schema version ${fromVersion} (this build understands up to v${CURRENT_SCHEMA_VERSION})`)
    } else if (fromVersion > targetVersion) {
      errors.push(`cannot downgrade schema from v${fromVersion} to v${targetVersion}`)
    }
    if (fromVersion === 0 && tableExists(db, 'schema_migrations')) {
      const count = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n
      if (count > 0) errors.push('schema_migrations has rows but no positive version')
    }
    if (fromVersion >= 1 && fromVersion < 3) warnings.push(`legacy schema v${fromVersion} will be upgraded on this start`)
  } catch (error) {
    errors.push(`version probe failed: ${error?.message ?? error}`)
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    integrity: integrity?.result ?? null,
    fromVersion,
    targetVersion,
    knownVersions: [...KNOWN_SCHEMA_VERSIONS],
  }
}

function episodeTokenCounts(db) {
  const live = db.prepare('SELECT COUNT(*) AS n FROM episodes WHERE deleted = 0').get().n
  const tokens = db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_tokens').get().n
  const orphans = db.prepare(`SELECT COUNT(*) AS n FROM episodes_fts_tokens f
    LEFT JOIN episodes e ON e.id = f.episode_id WHERE e.id IS NULL OR e.deleted = 1`).get().n
  const missing = db.prepare(`SELECT COUNT(*) AS n FROM episodes e
    WHERE e.deleted = 0 AND NOT EXISTS (SELECT 1 FROM episodes_fts_tokens f WHERE f.episode_id = e.id)`).get().n
  return { live, tokens, orphans, missing }
}

/**
 * Post-migration / startup structural check for v4. Fails closed: any missing
 * table, column, index, FTS virtual table, token coverage gap, or a
 * `schema_migrations` without 4 is an error, and the caller must refuse to
 * start (restore the pre-migration backup).
 *
 * Note on row counts: soft-deleted episodes (`deleted = 1`) are never present
 * in either FTS table (deleteEpisode removes both rows), so token coverage is
 * compared against live episodes (`deleted = 0`) — this is the only
 * interpretation consistent with the dual-write/delete contract. The same
 * count is what startup-guard reports for the legacy table.
 */
export function postMigrationCheck(db, { strictCounts = true, requiredVersion = CURRENT_SCHEMA_VERSION } = {}) {
  const errors = []
  const warnings = []
  const checks = { tables: [], columns: [], indexes: [], fts: [], counts: null, migrationRow: false }
  const wantV5 = Number(requiredVersion) >= 5
  const wantV6 = Number(requiredVersion) >= 6
  if (!db || typeof db.prepare !== 'function') {
    return { ok: false, errors: ['database handle required'], warnings, checks }
  }
  let history
  try { history = versionHistory(db) } catch (error) {
    return { ok: false, errors: [`schema_migrations unreadable: ${error?.message ?? error}`], warnings, checks }
  }
  checks.migrationRow = history.includes(requiredVersion)
  if (!checks.migrationRow) errors.push(`schema_migrations is missing version ${requiredVersion}`)

  for (const [table, required] of Object.entries(V4_REQUIRED_COLUMNS)) {
    if (!tableExists(db, table)) { errors.push(`missing table: ${table}`); checks.tables.push({ table, ok: false }); continue }
    checks.tables.push({ table, ok: true })
    const have = columnsOf(db, table)
    const missing = required.filter((column) => !have.has(column))
    checks.columns.push({ table, ok: missing.length === 0, missing })
    if (missing.length > 0) errors.push(`table ${table} is missing columns: ${missing.join(', ')}`)
  }
  for (const [table, required] of Object.entries(V4_FTS_TABLES)) {
    if (!tableExists(db, table)) { errors.push(`missing FTS table: ${table}`); checks.fts.push({ table, ok: false }); continue }
    const sql = tableSql(db, table) ?? ''
    const isFts5 = /USING\s+fts5\b/i.test(sql)
    const have = columnsOf(db, table)
    const missing = required.filter((column) => !have.has(column))
    const ok = isFts5 && missing.length === 0
    checks.fts.push({ table, ok, isFts5, missing })
    if (!isFts5) errors.push(`${table} is not an FTS5 virtual table`)
    if (missing.length > 0) errors.push(`${table} is missing columns: ${missing.join(', ')}`)
  }
  for (const index of V4_REQUIRED_INDEXES) {
    const ok = indexExists(db, index)
    checks.indexes.push({ index, ok })
    if (!ok) errors.push(`missing index: ${index}`)
  }
  if (wantV5) {
    // v5 strong check (NFR-14): the v4 checks above are kept unconditionally,
    // and the v5 tables/indexes plus the new columns are verified on top.
    for (const table of V5_REQUIRED_TABLES) {
      if (!tableExists(db, table)) {
        errors.push(`missing table: ${table}`)
        checks.tables.push({ table, ok: false, version: 5 })
      } else {
        checks.tables.push({ table, ok: true, version: 5 })
      }
    }
    for (const [table, required] of Object.entries(V5_REQUIRED_COLUMNS)) {
      if (!tableExists(db, table)) continue
      const have = columnsOf(db, table)
      const missing = required.filter((column) => !have.has(column))
      checks.columns.push({ table, ok: missing.length === 0, missing, version: 5 })
      if (missing.length > 0) errors.push(`table ${table} is missing columns: ${missing.join(', ')}`)
    }
    for (const index of V5_REQUIRED_INDEXES) {
      const ok = indexExists(db, index)
      checks.indexes.push({ index, ok, version: 5 })
      if (!ok) errors.push(`missing index: ${index}`)
    }
  }
  if (wantV6) {
    // v6 strong check (NFR-19): the v4/v5 checks above stay unconditional and
    // the 15 v6 tables, their columns/indexes and the documents FTS5 table are
    // verified on top. A failure refuses startup and points at the backup.
    for (const table of V6_REQUIRED_TABLES) {
      if (!tableExists(db, table)) {
        errors.push(`missing table: ${table}`)
        checks.tables.push({ table, ok: false, version: 6 })
      } else {
        checks.tables.push({ table, ok: true, version: 6 })
      }
    }
    for (const [table, required] of Object.entries(V6_REQUIRED_COLUMNS)) {
      if (!tableExists(db, table)) continue
      const have = columnsOf(db, table)
      const missing = required.filter((column) => !have.has(column))
      checks.columns.push({ table, ok: missing.length === 0, missing, version: 6 })
      if (missing.length > 0) errors.push(`table ${table} is missing columns: ${missing.join(', ')}`)
    }
    for (const index of V6_REQUIRED_INDEXES) {
      const ok = indexExists(db, index)
      checks.indexes.push({ index, ok, version: 6 })
      if (!ok) errors.push(`missing index: ${index}`)
    }
    if (tableExists(db, 'documents_fts')) {
      const sql = tableSql(db, 'documents_fts') ?? ''
      const isFts5 = /USING\s+fts5\b/i.test(sql)
      checks.fts.push({ table: 'documents_fts', ok: isFts5, isFts5, version: 6 })
      if (!isFts5) errors.push('documents_fts is not an FTS5 virtual table')
    }
  }
  if (Number(requiredVersion) >= 16) {
    // v2.58.0 (v16): session_memory_modes（会话级记忆档位）表 + 两个索引的结构检查。
    for (const table of ['session_memory_modes']) {
      if (!tableExists(db, table)) {
        errors.push(`missing table: ${table}`)
        checks.tables.push({ table, ok: false, version: 16 })
      } else {
        checks.tables.push({ table, ok: true, version: 16 })
      }
    }
    for (const index of ['idx_session_memory_modes_subject_session', 'idx_session_memory_modes_subject_updated']) {
      const ok = indexExists(db, index)
      checks.indexes.push({ index, ok, version: 16 })
      if (!ok) errors.push(`missing index: ${index}`)
    }
  }
  if (Number(requiredVersion) >= 17) {
    // v2.63.0 (v17): people.external_ids_json（额外外部 ID）列的结构检查。
    if (!tableExists(db, 'people')) {
      errors.push('missing table: people')
      checks.tables.push({ table: 'people', ok: false, version: 17 })
    } else {
      const have = columnsOf(db, 'people')
      const missing = have.has('external_ids_json') ? [] : ['external_ids_json']
      checks.columns.push({ table: 'people', ok: missing.length === 0, missing, version: 17 })
      if (missing.length > 0) errors.push(`table people is missing columns: ${missing.join(', ')}`)
    }
  }
  if (Number(requiredVersion) >= 18) {
    // v2.68.0 (v18): people.band_key（关系档位账本）列的结构检查。
    if (!tableExists(db, 'people')) {
      errors.push('missing table: people')
      checks.tables.push({ table: 'people', ok: false, version: 18 })
    } else {
      const have = columnsOf(db, 'people')
      const missing = have.has('band_key') ? [] : ['band_key']
      checks.columns.push({ table: 'people', ok: missing.length === 0, missing, version: 18 })
      if (missing.length > 0) errors.push(`table people is missing columns: ${missing.join(', ')}`)
    }
  }
  if (Number(requiredVersion) >= 19) {
    // v2.69.0 (v19): people_interaction_states 新表 + relationship_events.content_hash 列。
    if (!tableExists(db, 'people_interaction_states')) {
      errors.push('missing table: people_interaction_states')
      checks.tables.push({ table: 'people_interaction_states', ok: false, version: 19 })
    } else {
      const cols = columnsOf(db, 'people_interaction_states')
      const need = ['subject_id', 'person_id', 'band', 'load', 'peak_intensity', 'polarity', 'half_life_min',
        'decay_started_at', 'updated_at', 'boundary_points', 'boundary_level', 'boundary_cold_until',
        'boundary_last_at', 'boundary_apology_count']
      const missing = need.filter((c) => !cols.has(c))
      checks.columns.push({ table: 'people_interaction_states', ok: missing.length === 0, missing, version: 19 })
      if (missing.length > 0) errors.push(`table people_interaction_states is missing columns: ${missing.join(', ')}`)
    }
    if (!tableExists(db, 'relationship_events')) {
      errors.push('missing table: relationship_events')
      checks.tables.push({ table: 'relationship_events', ok: false, version: 19 })
    } else {
      const evCols = columnsOf(db, 'relationship_events')
      const missing = evCols.has('content_hash') ? [] : ['content_hash']
      checks.columns.push({ table: 'relationship_events', ok: missing.length === 0, missing, version: 19 })
      if (missing.length > 0) errors.push(`table relationship_events is missing columns: ${missing.join(', ')}`)
    }
  }
  if (checks.tables.every((item) => item.ok) && checks.fts.every((item) => item.ok)) {
    try {
      const counts = episodeTokenCounts(db)
      checks.counts = counts
      // Token coverage is a hard error right after the v4 backfill. On later
      // opens it is a warning: soft-delete/restore paths outside LifeStore may
      // update `episodes.deleted` with raw SQL and rebuild the index lazily
      // (same semantics as the legacy episodes_fts count check in the guard).
      const countErrors = strictCounts ? errors : warnings
      if (counts.tokens !== counts.live) countErrors.push(`episodes_fts_tokens has ${counts.tokens} rows but ${counts.live} live episodes exist`)
      if (counts.orphans > 0) countErrors.push(`episodes_fts_tokens has ${counts.orphans} rows for deleted/missing episodes`)
      if (counts.missing > 0) countErrors.push(`${counts.missing} live episodes have no episodes_fts_tokens row`)
      const meta = db.prepare('SELECT * FROM embedding_meta WHERE id = 1').get()
      if (!meta) errors.push('embedding_meta singleton row (id=1) is missing')
      else if (!['ready', 'rebuild_required', 'rebuilding', 'disabled'].includes(meta.status)) errors.push(`embedding_meta.status is invalid: ${meta.status}`)
      checks.embeddingMeta = meta ? { modelId: meta.model_id, dim: meta.dim, status: meta.status } : null
    } catch (error) {
      errors.push(`v4 consistency probe failed: ${error?.message ?? error}`)
    }
  }
  return { ok: errors.length === 0, errors, warnings, checks, version: history.length > 0 ? history[history.length - 1] : 0 }
}

/* -------------------------------------------------------------------------- */
/* Backfill / seed helpers (exported so reindex CLI can reuse them)            */
/* -------------------------------------------------------------------------- */

/**
 * Rebuild `episodes_fts_tokens` from `episodes` (live rows only). Runs in the
 * caller's transaction; inserts in chunks of `batchSize` (200 by default).
 * @returns {{rows:number, batches:number}}
 */
export function rebuildEpisodeFtsTokens(db, { batchSize = 200 } = {}) {
  const size = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : 200
  const rows = db.prepare('SELECT id, content FROM episodes WHERE deleted = 0 ORDER BY created_at, id').all()
  db.exec('DELETE FROM episodes_fts_tokens')
  const insert = db.prepare('INSERT INTO episodes_fts_tokens(episode_id, content_tokens) VALUES (?, ?)')
  let batches = 0
  for (let offset = 0; offset < rows.length; offset += size) {
    for (const row of rows.slice(offset, offset + size)) insert.run(row.id, buildIndexText(row.content))
    batches += 1
  }
  return { rows: rows.length, batches }
}

function seedEmbeddingMeta(db, { model, dim, now }) {
  const existing = db.prepare('SELECT id FROM embedding_meta WHERE id = 1').get()
  if (existing) return false
  db.prepare(`INSERT INTO embedding_meta (id, model_id, dim, metric, normalize, status, total_rows, embedded_rows, last_error, updated_at)
    VALUES (1, ?, ?, 'cosine', 1, 'disabled', 0, 0, NULL, ?)`).run(model, dim, now)
  return true
}

function positiveDim(value, fallback = 512) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 && n <= 65536 ? n : fallback
}

/**
 * Idempotent runtime backfill of legacy/text confidence values. v3 runs it
 * once during migration; LifeStore also calls it on every open because an
 * older process may still write text values into the same database (the
 * pre-v0.8 constructor did the same). Only rows that still need normalizing
 * are touched; the audit event is written once per affected subject.
 */
export function normalizeLegacyCandidateConfidence(db, { now = Date.now } = {}) {
  const rows = db.prepare(`SELECT id, subject_id, confidence FROM encoding_candidates
    WHERE typeof(confidence) NOT IN ('real', 'integer') OR confidence < 0 OR confidence > 1`).all()
  if (rows.length === 0) return { updated: 0 }
  const timestamp = typeof now === 'function' ? now() : now
  const update = db.prepare('UPDATE encoding_candidates SET confidence = ?, updated_at = ? WHERE id = ?')
  const bySubject = new Map()
  for (const row of rows) {
    const after = normalizeConfidence(row.confidence)
    update.run(after, timestamp, row.id)
    const items = bySubject.get(row.subject_id) ?? []
    items.push({ id: row.id, before: row.confidence, after })
    bySubject.set(row.subject_id, items)
  }
  const insertAudit = db.prepare(`INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
  for (const [subjectId, items] of bySubject) {
    insertAudit.run(`audit:${randomUUID()}`, subjectId, 'candidate_confidence_normalized',
      JSON.stringify({ updated: items.length, samples: items.slice(0, 5) }), timestamp)
  }
  return { updated: rows.length }
}

/* -------------------------------------------------------------------------- */
/* MIGRATIONS registry                                                         */
/* -------------------------------------------------------------------------- */

function ensureBaseSchema(db) {
  db.exec(V1_DDL)
}

/** Ordered, frozen descriptors: each version's DDL/backfill step. */
export const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: 'v1-base-schema',
    apply(db) { ensureBaseSchema(db) },
  }),
  Object.freeze({
    version: 2,
    name: 'v2-open-decisions-columns',
    apply(db) {
      // A legacy v1 database may only have a subset of the base tables.
      if (!tableExists(db, 'open_decisions')) ensureBaseSchema(db)
      const existing = columnsOf(db, 'open_decisions')
      for (const [name, definition] of OPEN_DECISION_ADDED_COLUMNS) {
        if (!existing.has(name)) db.exec(`ALTER TABLE open_decisions ADD COLUMN ${name} ${definition}`)
      }
    },
  }),
  Object.freeze({
    version: 3,
    name: 'v3-normalize-candidate-confidence',
    apply(db) {
      normalizeLegacyCandidateConfidence(db)
    },
  }),
  Object.freeze({
    version: 4,
    name: 'v4-long-term-semantic-layer-and-fts-tokens',
    apply(db, context = {}) {
      const now = typeof context.now === 'function' ? context.now() : Date.now()
      db.exec(V4_DDL)
      rebuildEpisodeFtsTokens(db, { batchSize: 200 })
      seedEmbeddingMeta(db, { model: context.embedModel, dim: positiveDim(context.embedDim), now })
    },
  }),
  Object.freeze({
    version: 5,
    name: 'v5-process-minimal-set-and-layers',
    apply(db) {
      ensureV5Ddl(db)
    },
  }),
  Object.freeze({
    version: 6,
    name: 'v6-context-documents-graph',
    apply(db) {
      ensureV6Ddl(db)
    },
  }),
  Object.freeze({
    version: 7,
    name: 'v7-initiatives',
    apply(db) {
      ensureV7Ddl(db)
    },
  }),
  Object.freeze({
    version: 8,
    name: 'v8-identity-proposals',
    apply(db) {
      ensureV8Ddl(db)
    },
  }),
  Object.freeze({
    version: 9,
    name: 'v9-people',
    apply(db) {
      ensureV9Ddl(db)
    },
  }),
  Object.freeze({
    version: 10,
    name: 'v10-people-notes',
    apply(db) {
      ensureV10Ddl(db)
    },
  }),
  Object.freeze({
    version: 11,
    name: 'v11-people-weight-mood',
    apply(db) {
      ensureV11Ddl(db)
    },
  }),
  Object.freeze({
    version: 12,
    name: 'v12-relationship-events',
    apply(db) {
      ensureV12Ddl(db)
    },
  }),
  Object.freeze({
    version: 13,
    name: 'v13-people-last-seen',
    apply(db) {
      ensureV13Ddl(db)
    },
  }),
  Object.freeze({
    version: 14,
    name: 'v14-entity-types',
    apply(db) {
      ensureV14Ddl(db)
    },
  }),
  Object.freeze({
    version: 15,
    name: 'v15-episode-gists',
    apply(db) {
      ensureV15Ddl(db)
    },
  }),
  Object.freeze({
    version: 16,
    name: 'v16-session-memory-modes',
    apply(db) {
      ensureV16Ddl(db)
    },
  }),
  Object.freeze({
    version: 17,
    name: 'v17-people-external-ids',
    apply(db) {
      ensureV17Ddl(db)
    },
  }),
  Object.freeze({
    version: 18,
    name: 'v18-people-band-key',
    apply(db) {
      ensureV18Ddl(db)
    },
  }),
  Object.freeze({
    version: 19,
    name: 'v19-people-interaction-states',
    apply(db) {
      ensureV19Ddl(db)
    },
  }),
])

/* -------------------------------------------------------------------------- */
/* Backup                                                                      */
/* -------------------------------------------------------------------------- */

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function parseKeyMaterial(value) {
  if (value == null) return null
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buffer = Buffer.from(value)
    return buffer.length === 32 ? buffer : null
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex')
    if (text.length === 32) return Buffer.from(text, 'utf8')
    try {
      const decoded = Buffer.from(text, 'base64')
      if (decoded.length === 32) return decoded
    } catch { /* ignore */ }
  }
  return null
}

/**
 * Resolve the 32-byte backup key: explicit option → LIFE_BACKUP_KEY env →
 * `<db dir>/keys/backup.key` (the deployment convention used by capture).
 */
export function resolveBackupKey({ backupKey, dbPath } = {}) {
  const explicit = parseKeyMaterial(backupKey)
  if (explicit) return { key: explicit, source: 'option' }
  const fromEnv = parseKeyMaterial(process.env.LIFE_BACKUP_KEY)
  if (fromEnv) return { key: fromEnv, source: 'env' }
  if (dbPath) {
    const keyPath = join(dirname(dbPath), 'keys', 'backup.key')
    if (existsSync(keyPath)) {
      const fromFile = parseKeyMaterial(readFileSync(keyPath))
      if (fromFile) return { key: fromFile, source: `file:${keyPath}` }
    }
  }
  return { key: null, source: null }
}

function makeEncryptedBackup(db, dbPath, { fromVersion, backupDir, backupKey, now }) {
  const resolved = resolveBackupKey({ backupKey, dbPath })
  if (!resolved.key) {
    throw new MigrationError(MIGRATION_CODES.BACKUP_KEY_MISSING,
      'migration requires an encrypted pre-migration backup but no 32-byte backup key was found (pass backupKey, LIFE_BACKUP_KEY, or <db dir>/keys/backup.key)',
      { fromVersion, dbPath })
  }
  const dir = backupDir ?? join(dirname(dbPath), 'backups')
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    let checkpoint = null
    try { checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() } catch { checkpoint = null }
    if (checkpoint && Number(checkpoint.busy ?? 0) !== 0) {
      throw new Error('WAL checkpoint is busy; refusing to back up a database with un-checkpointed WAL frames')
    }
    const ts = typeof now === 'function' ? now() : Date.now()
    const stamp = new Date(ts).toISOString().replace(/[:.]/g, '-')
    const destination = join(dir, `pre-migration-v${fromVersion}-${stamp}-${randomUUID().slice(0, 8)}.life`)
    const result = encryptBackup(dbPath, destination, resolved.key)
    chmodSync(destination, 0o600)
    const stats = statSync(destination)
    return { path: destination, bytes: result.bytes, size: stats.size, sha256: sha256File(destination), keySource: resolved.source, fromVersion }
  } catch (error) {
    if (error instanceof MigrationError) throw error
    throw new MigrationError(MIGRATION_CODES.BACKUP_FAILED, `encrypted pre-migration backup failed: ${error?.message ?? error}`, { fromVersion, backupDir: dir, cause: String(error?.message ?? error) })
  }
}

/* -------------------------------------------------------------------------- */
/* Runner                                                                      */
/* -------------------------------------------------------------------------- */

function validateTarget(targetVersion) {
  if (!Number.isInteger(targetVersion) || targetVersion < 1 || targetVersion > CURRENT_SCHEMA_VERSION) {
    throw new MigrationError(MIGRATION_CODES.INVALID_TARGET,
      `targetVersion must be an integer in 1..${CURRENT_SCHEMA_VERSION}`, { targetVersion })
  }
}

function makeAssertWrite({ lease, assertHeld }) {
  const fn = typeof assertHeld === 'function'
    ? assertHeld
    : (lease && typeof lease.assertHeld === 'function' ? () => lease.assertHeld() : null)
  if (!fn) return null
  return () => {
    try { fn() } catch (error) {
      throw new MigrationError(MIGRATION_CODES.LEASE_LOST, `writer lease is not held: ${error?.message ?? error}`, { cause: String(error?.message ?? error) })
    }
  }
}

function applyStep(db, step, context) {
  try {
    db.exec('BEGIN IMMEDIATE')
    step.apply(db, context)
    db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(step.version, context.now())
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw new MigrationError(MIGRATION_CODES.STEP_FAILED, `migration v${step.version} (${step.name}) failed: ${error?.message ?? error}`, {
      version: step.version, name: step.name, cause: String(error?.message ?? error),
    })
  }
}

function migrateOpenDatabase(db, { dbPath, targetVersion, backup, backupKey, backupDir, now, embedModel, embedDim, assertWrite, report }) {
  const pre = preMigrationCheck(db, { targetVersion })
  report.preCheck = pre
  if (!pre.ok) throw new MigrationError(MIGRATION_CODES.PRE_CHECK_FAILED, `pre-migration check failed: ${pre.errors.join('; ')}`, { errors: pre.errors, fromVersion: pre.fromVersion })
  const fromVersion = pre.fromVersion
  report.fromVersion = fromVersion
  report.toVersion = fromVersion
  const pending = MIGRATIONS.filter((step) => step.version > fromVersion && step.version <= targetVersion)
  report.pending = pending.map((step) => step.version)

  if (pending.length === 0) {
    report.noop = true
    if (targetVersion >= CURRENT_SCHEMA_VERSION && fromVersion >= CURRENT_SCHEMA_VERSION) {
      const post = postMigrationCheck(db, { strictCounts: false })
      report.postCheck = post
      if (!post.ok) {
        throw new MigrationError(MIGRATION_CODES.POST_CHECK_FAILED, `schema v${CURRENT_SCHEMA_VERSION} structure check failed: ${post.errors.join('; ')}`, { errors: post.errors, fromVersion, backup: report.backup })
      }
    }
    return report
  }

  assertWrite?.()
  // Back up any database that already holds state: versioned (v1–v3) or an
  // unversioned legacy file that still has user tables. A brand-new empty
  // database has nothing to protect and skips the backup.
  const hasExistingTables = ['episodes', 'subjects', 'encoding_candidates', 'recall_traces']
    .some((table) => tableExists(db, table))
  const needsBackup = Boolean(dbPath && backup !== false && (fromVersion > 0 || hasExistingTables))
  if (needsBackup) {
    report.backup = makeEncryptedBackup(db, dbPath, { fromVersion, backupDir, backupKey, now })
  }
  report.backupRequired = needsBackup

  // Legacy database with version rows already present: make sure every base
  // table exists (e.g. audit_log) before later steps rely on them. On a fresh
  // database step 1 does this inside its own transaction.
  if (fromVersion >= 1) {
    assertWrite?.()
    try {
      db.exec('BEGIN IMMEDIATE')
      ensureBaseSchema(db)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw new MigrationError(MIGRATION_CODES.STEP_FAILED, `base schema ensure failed: ${error?.message ?? error}`, { cause: String(error?.message ?? error) })
    }
  }

  const context = { now, embedModel, embedDim }
  for (const step of pending) {
    assertWrite?.()
    try {
      applyStep(db, step, context)
    } catch (error) {
      if (error instanceof MigrationError) {
        error.details = { ...error.details, fromVersion, appliedSoFar: [...report.applied], backup: report.backup, targetVersion }
      }
      throw error
    }
    report.applied.push(step.version)
    report.toVersion = step.version
  }

  if (fromVersion > 0) {
    // Only upgrades of an existing database leave an audit trail; a brand-new
    // database must stay audit-empty (replay/export suites rely on that).
    assertWrite?.()
    try {
      db.prepare(`INSERT INTO audit_log (id, subject_id, event, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(`audit:${randomUUID()}`, null, 'schema_migration', JSON.stringify({
          fromVersion, toVersion: report.toVersion, applied: report.applied,
          backup: report.backup ? { file: report.backup.path.split(/[\\/]/).pop(), sha256: report.backup.sha256, bytes: report.backup.bytes } : null,
        }), context.now())
    } catch { /* audit is best-effort once the migration itself committed */ }
  }

  if (targetVersion >= CURRENT_SCHEMA_VERSION) {
    const post = postMigrationCheck(db)
    report.postCheck = post
    if (!post.ok) {
      throw new MigrationError(MIGRATION_CODES.POST_CHECK_FAILED, `schema v${CURRENT_SCHEMA_VERSION} structure check failed: ${post.errors.join('; ')}`, {
        errors: post.errors, fromVersion, applied: report.applied, backup: report.backup,
        hint: report.backup ? `restore the pre-migration backup at ${report.backup.path}` : 'restore the latest backup before starting the service',
      })
    }
  }
  return report
}

/**
 * Migrate (or dry-run migrate) a life-core database.
 *
 * @param {object} options
 * @param {import('node:sqlite').DatabaseSync} [options.db] open handle (owned by caller)
 * @param {string} [options.dbPath] database file path (opened/owned by this call when `db` is absent)
 * @param {number} [options.targetVersion=4]
 * @param {boolean} [options.dryRun=false] migrate a /tmp copy; never touches the source
 * @param {false|true|object} [options.backup=true] false skips the encrypted backup (tests only)
 * @param {Buffer|string} [options.backupKey] 32-byte key, 64-char hex, or base64
 * @param {string} [options.backupDir]
 * @param {{assertHeld:Function}} [options.lease] real WriterLease instance
 * @param {Function} [options.assertHeld]
 * @param {Function} [options.now]
 * @param {string} [options.embedModel]
 * @param {number} [options.embedDim]
 */
export function runMigrations(options = {}) {
  const {
    db: providedDb, dbPath = null, targetVersion = CURRENT_SCHEMA_VERSION, dryRun = false,
    backup = true, backupKey, backupDir, lease, assertHeld, now = Date.now, embedModel, embedDim,
  } = options
  const clock = typeof now === 'function' ? now : () => now
  validateTarget(targetVersion)
  if (dryRun) {
    if (providedDb || !dbPath) {
      throw new MigrationError(MIGRATION_CODES.DRY_RUN_UNSUPPORTED, 'dry-run needs a database file path (dbPath); open handles are migrated directly', { dbPath })
    }
    return dryRunMigrations({ dbPath, targetVersion, now: clock, embedModel, embedDim })
  }

  let db = providedDb
  let owned = false
  let resolvedPath = dbPath
  if (!db) {
    if (typeof dbPath !== 'string' || dbPath.length === 0) {
      throw new MigrationError(MIGRATION_CODES.DB_REQUIRED, 'runMigrations requires either { db } or { dbPath }')
    }
    db = new DatabaseSync(dbPath)
    owned = true
    try { db.exec('PRAGMA busy_timeout = 5000') } catch { /* best effort */ }
  }
  const context = { now: clock, embedModel, embedDim }
  const report = {
    ok: true, dryRun: false, fromVersion: null, toVersion: null, targetVersion,
    applied: [], pending: [], noop: false, backup: null, backupRequired: false,
    preCheck: null, postCheck: null, dbPath: resolvedPath,
  }
  const assertWrite = makeAssertWrite({ lease, assertHeld })
  try {
    return migrateOpenDatabase(db, {
      dbPath: resolvedPath,
      targetVersion,
      backup,
      backupKey,
      backupDir,
      now: clock,
      embedModel: embedModel ?? process.env.LIFE_EMBED_MODEL ?? 'bge-small-zh-v1.5',
      embedDim: positiveDim(embedDim ?? process.env.LIFE_EMBED_DIM ?? 512),
      assertWrite,
      report,
    })
  } finally {
    if (owned) db.close()
  }
}

function copyDatabaseFiles(source, destination) {
  copyFileSync(source, destination)
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${source}${suffix}`)) copyFileSync(`${source}${suffix}`, `${destination}${suffix}`)
  }
}

/**
 * Dry-run: copy the database(+wal/shm) into os.tmpdir(), migrate the copy,
 * run the v4 post-check there, then delete the copy. The source file is never
 * opened for writing.
 */
export function dryRunMigrations({ dbPath, targetVersion = CURRENT_SCHEMA_VERSION, now = Date.now, embedModel, embedDim } = {}) {
  if (typeof dbPath !== 'string' || dbPath.length === 0 || !existsSync(dbPath)) {
    throw new MigrationError(MIGRATION_CODES.DB_REQUIRED, `dry-run requires an existing database file: ${dbPath}`)
  }
  validateTarget(targetVersion)
  const clock = typeof now === 'function' ? now : () => now
  const dir = mkdtempSync(join(tmpdir(), 'life-migrate-dryrun-'))
  const copyPath = join(dir, 'life.db')
  try {
    copyDatabaseFiles(dbPath, copyPath)
    const report = runMigrations({ dbPath: copyPath, targetVersion, backup: false, now: clock, embedModel, embedDim })
    return { ...report, dryRun: true, sourcePath: dbPath, copyPath: null }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Convenience wrapper used by LifeStore: run migrations and attach the report.
 * (Kept as a named export so callers do not need to branch on dry-run.)
 */
export function migrateStoreDatabase(db, dbPath, options = {}) {
  return runMigrations({ db, dbPath, ...options })
}
