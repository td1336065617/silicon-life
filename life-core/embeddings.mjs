/**
 * embeddings.mjs — v0.8 batch 3 (FR-22 / C-13): local embedding client,
 * backfill, coverage/status and the atomic `embedding_meta` switch.
 *
 * Design constraints (硅基生命-设计-v0.8.md §FR-22, 实现文档-v0.8.md §1.1/§8):
 *  - embeddings MUST run on this machine. The endpoint is loopback-only
 *    (`127.0.0.1`, `::1`, `localhost` — checked on the parsed URL hostname,
 *    never on a string prefix). A non-loopback URL throws EMBED_NON_LOOPBACK
 *    before any fetch is attempted (fail closed).
 *  - cross-origin redirects are forbidden: `redirect: 'manual'`; any 3xx throws
 *    EMBED_REDIRECT_REJECTED, and when the response carries a `url` its host
 *    must still be loopback (otherwise EMBED_NON_LOOPBACK).
 *  - per-call timeout (default 10s) -> EMBED_TIMEOUT; non-2xx ->
 *    EMBED_HTTP_<status>; invalid JSON -> EMBED_BAD_RESPONSE; wrong vector
 *    count / dimension / non-finite / all-zero -> EMBED_BAD_VECTOR.
 *  - text is clipped to 4096 characters per segment; empty input returns []
 *    without sending a request.
 *  - every vector is L2-normalized and returned as Float32Array[].
 *  - vectors are bound to the content version via `content_hash`; a row is only
 *    fresh when its stored hash equals the current canonical content hash.
 *  - `backfillEmbeddings` never takes a lease/transaction itself (the caller
 *    holds the WriterLease); a single row/batch failure is recorded in
 *    `errors` and never thrown.
 *  - meta identity: the semantic route is only usable when
 *    `embedding_meta.status === 'ready'` and model/dim match; rebuilding keeps
 *    the old `model_id`/`dim` until coverage is complete, then ONE transaction
 *    switches identity and clears the old-model rows.
 *
 * Pure module for the client/vector math; the store part uses the LifeStore
 * embedding methods (`upsertEmbedding`, `loadEmbeddings`, `getEmbeddingMeta`,
 * `setEmbeddingMeta`, `listEmbeddableRows`, `clearEmbeddings`) when present.
 */
import { contentHash } from './text-index.mjs'

export const DEFAULT_EMBED_URL = 'http://127.0.0.1:11434'
export const DEFAULT_EMBED_MODEL = 'bge-small-zh-v1.5'
export const DEFAULT_EMBED_DIM = 512
export const DEFAULT_EMBED_TIMEOUT_MS = 10_000
export const DEFAULT_EMBED_BATCH = 32
export const DEFAULT_EMBED_MAX_ROWS_PER_DAY = 2000
export const MAX_EMBED_CHARS = 4096
export const EMBED_PATH = '/api/embed'
export const OWNER_TYPES = Object.freeze(['episode', 'memory_entry'])

export class EmbeddingError extends Error {
  constructor(code, message, extra = {}) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'EmbeddingError'
    this.code = code
    Object.assign(this, extra)
  }
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function nonNegativeInt(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

/**
 * True only for the three loopback hostnames the shim may bind:
 * `127.0.0.1`, `::1` and `localhost`. Parsed-URL hostnames for IPv6 include
 * brackets (`[::1]`) — both forms are accepted.
 */
export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false
  let host = hostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host.endsWith('.')) host = host.slice(0, -1)
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

/** Parse a URL and require an http(s) loopback host (fail closed on errors). */
export function isLoopbackUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  let parsed
  try { parsed = new URL(value) } catch { return false }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return isLoopbackHostname(parsed.hostname)
}

function assertLoopbackBaseUrl(url) {
  if (!isLoopbackUrl(url)) {
    throw new EmbeddingError('EMBED_NON_LOOPBACK', `embedding URL must be loopback (127.0.0.1 / ::1 / localhost): ${String(url)}`)
  }
  return String(url).replace(/\/+$/, '')
}

/** Resolve embedding config from env + overrides; non-loopback disables it. */
export function resolveEmbedConfig(env = process.env, overrides = {}) {
  const e = env ?? {}
  const o = overrides ?? {}
  const rawUrl = o.url ?? (e.LIFE_EMBED_URL !== undefined && e.LIFE_EMBED_URL !== '' ? e.LIFE_EMBED_URL : DEFAULT_EMBED_URL)
  const model = String(o.model ?? (e.LIFE_EMBED_MODEL || DEFAULT_EMBED_MODEL))
  const dim = positiveInt(o.dim ?? e.LIFE_EMBED_DIM, DEFAULT_EMBED_DIM)
  const timeoutMs = positiveInt(o.timeoutMs ?? e.LIFE_EMBED_TIMEOUT_MS, DEFAULT_EMBED_TIMEOUT_MS)
  const batchSize = positiveInt(o.batchSize ?? e.LIFE_EMBED_BATCH, DEFAULT_EMBED_BATCH)
  const maxRowsPerDay = nonNegativeInt(o.maxRowsPerDay ?? e.LIFE_EMBED_MAX_ROWS_PER_DAY, DEFAULT_EMBED_MAX_ROWS_PER_DAY)
  const requestedEnabled = o.enabled ?? (e.LIFE_EMBED_ENABLED === undefined || e.LIFE_EMBED_ENABLED === ''
    ? true : !['0', 'false', 'off', 'no'].includes(String(e.LIFE_EMBED_ENABLED).trim().toLowerCase()))
  let error = null
  if (!isLoopbackUrl(rawUrl)) error = 'EMBED_NON_LOOPBACK'
  const enabled = requestedEnabled === true && error === null
  return { enabled, url: rawUrl, model, dim, timeoutMs, batchSize, maxRowsPerDay, error }
}

function clipText(text) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  return value.length > MAX_EMBED_CHARS ? value.slice(0, MAX_EMBED_CHARS) : value
}

function assertVector(vector, dim, label = 'vector') {
  if (vector === null || vector === undefined || typeof vector === 'number' || typeof vector === 'string') {
    throw new EmbeddingError('EMBED_BAD_VECTOR', `${label} is not an array of numbers`)
  }
  if (typeof vector.length !== 'number') {
    throw new EmbeddingError('EMBED_BAD_VECTOR', `${label} has no length`)
  }
  if (vector.length !== dim) {
    throw new EmbeddingError('EMBED_BAD_VECTOR', `${label} dimension ${vector.length} != ${dim}`)
  }
  let sum = 0
  for (let index = 0; index < dim; index += 1) {
    const value = vector[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new EmbeddingError('EMBED_BAD_VECTOR', `${label}[${index}] is not a finite number`)
    }
    sum += value * value
  }
  const norm = Math.sqrt(sum)
  if (!(norm > 0) || !Number.isFinite(norm)) {
    throw new EmbeddingError('EMBED_BAD_VECTOR', `${label} is an all-zero vector`)
  }
  return norm
}

function normalizeVector(vector, dim, label = 'vector') {
  const norm = assertVector(vector, dim, label)
  const out = new Float32Array(dim)
  for (let index = 0; index < dim; index += 1) out[index] = vector[index] / norm
  return out
}

/**
 * Local-only embedding client for the Ollama-compatible shim.
 *
 * @param {object} options
 * @param {string} [options.url] base URL (loopback only)
 * @param {string} [options.model]
 * @param {number} [options.dim]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 */
export class EmbeddingClient {
  constructor({
    url = DEFAULT_EMBED_URL,
    model = DEFAULT_EMBED_MODEL,
    dim = DEFAULT_EMBED_DIM,
    timeoutMs = DEFAULT_EMBED_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    egress = null,
    now = () => Date.now(),
  } = {}) {
    this.url = assertLoopbackBaseUrl(url)
    this.endpoint = `${this.url}${EMBED_PATH}`
    this.model = String(model || DEFAULT_EMBED_MODEL)
    this.dim = positiveInt(dim, DEFAULT_EMBED_DIM)
    this.timeoutMs = positiveInt(timeoutMs, DEFAULT_EMBED_TIMEOUT_MS)
    this.fetchImpl = fetchImpl
    this.egress = egress
    this.now = typeof now === 'function' ? now : () => Date.now()
    if (typeof this.fetchImpl !== 'function') {
      throw new EmbeddingError('EMBED_NO_FETCH', 'fetchImpl is required')
    }
  }

  /**
   * Embed a list of texts. An empty list returns [] without any request.
   * @param {string[]} texts
   * @returns {Promise<Float32Array[]>}
   */
  async embed(texts) {
    const input = Array.isArray(texts) ? texts : (texts === undefined || texts === null ? [] : [texts])
    if (input.length === 0) return []
    // Re-check on every call: a mutated endpoint must never egress off-host.
    if (!isLoopbackUrl(this.endpoint) || !isLoopbackUrl(this.url)) {
      throw new EmbeddingError('EMBED_NON_LOOPBACK', `embedding endpoint must be loopback: ${this.endpoint}`)
    }
    const payload = input.map((text) => clipText(text))

    if (this.egress && typeof this.egress.check === 'function') {
      const decision = this.egress.check({
        surface: 'background_embedding',
        mode: 'record',
        purpose: 'embedding',
        endpoint: this.url,
        // Stored memory text is recorded content -> explicit normal label
        // (the gate fails closed on untagged units).
        units: payload.map((text) => ({ text, classification: 'normal' })),
      })
      if (!decision || decision.allowed !== true) {
        throw new EmbeddingError('EMBED_EGRESS_DENIED', `background_embedding gate denied the request: ${decision?.reason ?? 'denied'}`)
      }
    }

    let controller = null
    try { controller = new AbortController() } catch { controller = null }
    let timer = null
    let timedOut = false
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        try { controller?.abort() } catch {}
        reject(new EmbeddingError('EMBED_TIMEOUT', `embedding request timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
    })

    const work = (async () => {
      const request = {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: payload }),
      }
      if (controller) request.signal = controller.signal
      let response
      try {
        response = await this.fetchImpl(this.endpoint, request)
      } catch (error) {
        if (timedOut || error?.name === 'AbortError') {
          throw new EmbeddingError('EMBED_TIMEOUT', `embedding request aborted after ${this.timeoutMs}ms`)
        }
        throw new EmbeddingError('EMBED_FETCH_FAILED', String(error?.message ?? error).slice(0, 300))
      }
      if (!response || typeof response !== 'object') {
        throw new EmbeddingError('EMBED_BAD_RESPONSE', 'fetch returned no response object')
      }
      const status = Number(response.status)
      if (response.redirected === true || (Number.isFinite(status) && status >= 300 && status < 400)) {
        throw new EmbeddingError('EMBED_REDIRECT_REJECTED', `embedding endpoint redirected (status ${status}); redirects are not followed`)
      }
      if (typeof response.url === 'string' && response.url.length > 0 && !isLoopbackUrl(response.url)) {
        throw new EmbeddingError('EMBED_NON_LOOPBACK', `embedding response host is not loopback: ${response.url}`)
      }
      if (!(Number.isFinite(status) && status >= 200 && status < 300)) {
        throw new EmbeddingError(`EMBED_HTTP_${status}`, `embedding endpoint returned HTTP ${status}`)
      }
      let body
      try {
        if (typeof response.json === 'function') body = await response.json()
        else if (typeof response.text === 'function') body = JSON.parse(await response.text())
        else throw new Error('response has no body reader')
      } catch (error) {
        if (timedOut || error?.name === 'AbortError') {
          throw new EmbeddingError('EMBED_TIMEOUT', `embedding response aborted after ${this.timeoutMs}ms`)
        }
        throw new EmbeddingError('EMBED_BAD_RESPONSE', `invalid JSON from embedding endpoint: ${String(error?.message ?? error).slice(0, 200)}`)
      }
      if (!body || typeof body !== 'object' || !Array.isArray(body.embeddings)) {
        throw new EmbeddingError('EMBED_BAD_RESPONSE', 'embedding response has no embeddings array')
      }
      if (body.embeddings.length !== payload.length) {
        throw new EmbeddingError('EMBED_BAD_VECTOR', `expected ${payload.length} embeddings, got ${body.embeddings.length}`)
      }
      return body.embeddings.map((vector, index) => normalizeVector(vector, this.dim, `embeddings[${index}]`))
    })()
    // The losing side of Promise.race must never become an unhandled rejection.
    work.catch(() => {})

    try {
      return await Promise.race([work, timeoutPromise])
    } catch (error) {
      if (timedOut || error?.name === 'AbortError') {
        throw new EmbeddingError('EMBED_TIMEOUT', `embedding request timed out after ${this.timeoutMs}ms`)
      }
      if (error instanceof EmbeddingError) throw error
      throw new EmbeddingError('EMBED_FETCH_FAILED', String(error?.message ?? error).slice(0, 300))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async embedOne(text) {
    const vectors = await this.embed([text])
    return vectors[0] ?? null
  }
}

/** A stored vector is fresh only when its content_hash equals the current text hash. */
export function isVectorFresh(row, currentHash) {
  if (!row || typeof row !== 'object') return false
  if (typeof currentHash !== 'string' || currentHash.length === 0) return false
  return typeof row.content_hash === 'string' && row.content_hash.length > 0 && row.content_hash === currentHash
}

function safeMeta(store) {
  try { return typeof store?.getEmbeddingMeta === 'function' ? store.getEmbeddingMeta() : null } catch { return null }
}

function safeEmbeddableRows(store) {
  try { return typeof store?.listEmbeddableRows === 'function' ? store.listEmbeddableRows() : [] } catch { return [] }
}

function loadEmbeddingMap(store, ownerType, model, dim) {
  const map = new Map()
  try {
    if (typeof store?.loadEmbeddings !== 'function') return map
    const rows = store.loadEmbeddings({ ownerType, model, dim }, { skipInvalid: true })
    for (const row of rows ?? []) map.set(row.owner_id, row)
  } catch { /* unreadable table -> treated as no vectors */ }
  return map
}

/**
 * Coverage / health summary.
 *
 * Definitions (documented for tests + FR-24):
 *  - total     = embeddable canonical rows = non-deleted episodes + active
 *                memory_entries with injectable=1;
 *  - embedded  = rows that have a vector row for the configured model+dim;
 *  - fresh     = rows whose configured-model vector's content_hash equals the
 *                current canonical content hash;
 *  - coverage  = fresh / total, or null when total === 0;
 *  - status    = meta.status, overridden to `rebuild_required` when the
 *                configured model/dim differs from the meta identity, or
 *                `disabled` when no meta row exists.
 */
export function embeddingStatus(store, { model = DEFAULT_EMBED_MODEL, dim = DEFAULT_EMBED_DIM } = {}) {
  const configuredModel = String(model || DEFAULT_EMBED_MODEL)
  const configuredDim = positiveInt(dim, DEFAULT_EMBED_DIM)
  const meta = safeMeta(store)
  const rows = safeEmbeddableRows(store)
  const total = rows.length
  const vectors = {
    episode: loadEmbeddingMap(store, 'episode', configuredModel, configuredDim),
    memory_entry: loadEmbeddingMap(store, 'memory_entry', configuredModel, configuredDim),
  }
  let embedded = 0
  let fresh = 0
  for (const row of rows) {
    const map = vectors[row.owner_type === 'memory_entry' ? 'memory_entry' : 'episode']
    const vector = map?.get(row.owner_id)
    if (!vector) continue
    embedded += 1
    if (isVectorFresh(vector, contentHash(row.content))) fresh += 1
  }
  const coverage = total === 0 ? null : fresh / total
  let status = meta?.status ?? 'disabled'
  // During `rebuilding` meta intentionally still names the OLD model; that
  // mismatch is expected and the status stays `rebuilding` (not rebuild_required).
  if (
    meta && meta.status !== 'rebuilding'
    && (String(meta.model_id) !== configuredModel || Number(meta.dim) !== configuredDim)
  ) {
    status = 'rebuild_required'
  }
  return {
    configuredModel,
    configuredDim,
    meta,
    total,
    embedded,
    fresh,
    coverage,
    status,
    lastError: meta?.last_error ?? null,
  }
}

function failure(code, error, extra = {}) {
  return { code, message: String(error?.message ?? error ?? code).slice(0, 300), ...extra }
}

/**
 * Embed canonical rows into `embeddings` in batches.
 *
 * No lease/transaction is opened here: the caller (CLI/sleep job) holds the
 * WriterLease. A failed batch or row is recorded in `errors` and the loop
 * continues. `embedding_meta.status` is set to `rebuilding` first (semantic
 * route off, meta still names the old model) and switched to the target
 * model/dim with `ready` in ONE transaction only after every embeddable row is
 * fresh and no failure occurred; old-model rows are cleared in that same
 * transaction. Re-running is idempotent (fresh rows are skipped).
 *
 * @returns {Promise<{attempted:number, embedded:number, skipped:number,
 *   failed:number, errors:Array<object>, switched:boolean, status:string|null}>}
 */
export async function backfillEmbeddings(store, {
  client,
  ownerTypes = OWNER_TYPES,
  limit = 200,
  batchSize = DEFAULT_EMBED_BATCH,
  now = Date.now,
} = {}) {
  if (!client || typeof client.embed !== 'function') {
    throw new EmbeddingError('EMBED_NO_CLIENT', 'backfillEmbeddings requires an EmbeddingClient')
  }
  const targetModel = String(client.model)
  const targetDim = positiveInt(client.dim, DEFAULT_EMBED_DIM)
  const nowFn = typeof now === 'function' ? now : () => Number(now)
  const types = new Set((Array.isArray(ownerTypes) ? ownerTypes : [ownerTypes]).map(String))
  for (const type of types) {
    if (!OWNER_TYPES.includes(type)) throw new EmbeddingError('EMBED_BAD_OWNER_TYPE', `unknown owner_type: ${type}`)
  }
  const maxRows = nonNegativeInt(limit, 200)
  const size = positiveInt(batchSize, DEFAULT_EMBED_BATCH)
  const result = { attempted: 0, embedded: 0, skipped: 0, failed: 0, errors: [], switched: false, status: null }

  let allRows = []
  try { allRows = safeEmbeddableRows(store).filter((row) => types.has(row.owner_type)) } catch (error) {
    result.errors.push(failure('EMBED_LIST_FAILED', error))
    return result
  }

  // Step 1: semantic route off while rebuilding; keep the old meta identity.
  try {
    if (typeof store?.setEmbeddingMeta === 'function') {
      const before = safeMeta(store)
      const patch = { status: 'rebuilding', updated_at: nowFn() }
      if (!before) Object.assign(patch, { model_id: targetModel, dim: targetDim, metric: 'cosine', normalize: 1 })
      store.setEmbeddingMeta(patch)
    }
  } catch (error) {
    result.errors.push(failure('EMBED_META_FAILED', error))
  }

  // Step 2: skip rows whose target-model vector is already fresh.
  const existing = new Map()
  for (const type of types) {
    for (const [ownerId, row] of loadEmbeddingMap(store, type, targetModel, targetDim)) {
      existing.set(`${type}:${ownerId}`, row)
    }
  }
  // Collect up to maxRows *pending* rows by scanning the whole list: the
  // previous slice(maxRows)-then-skip approach re-examined the same first page
  // on every run, so a repeat --backfill never reached rows past it.
  const pending = []
  let examined = 0
  if (maxRows > 0) {
    for (const row of allRows) {
      examined += 1
      const hash = contentHash(row.content)
      if (isVectorFresh(existing.get(`${row.owner_type}:${row.owner_id}`), hash)) {
        result.skipped += 1
        continue
      }
      if (typeof row.content !== 'string' || row.content.trim().length === 0) {
        result.skipped += 1
        continue
      }
      pending.push({ row, hash })
      if (pending.length >= maxRows) break
    }
  }
  result.attempted = examined

  // Step 3: embed in batches; failures never throw.
  for (let offset = 0; offset < pending.length; offset += size) {
    const batch = pending.slice(offset, offset + size)
    let vectors
    try {
      vectors = await client.embed(batch.map((item) => item.row.content))
    } catch (error) {
      const entry = failure(error?.code ?? 'EMBED_FAILED', error)
      for (const item of batch) {
        result.failed += 1
        result.errors.push({ ...entry, owner_type: item.row.owner_type, owner_id: item.row.owner_id })
      }
      continue
    }
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      for (const item of batch) {
        result.failed += 1
        result.errors.push({
          code: 'EMBED_BAD_VECTOR', message: 'batch result count mismatch',
          owner_type: item.row.owner_type, owner_id: item.row.owner_id,
        })
      }
      continue
    }
    for (let index = 0; index < batch.length; index += 1) {
      const { row, hash } = batch[index]
      try {
        store.upsertEmbedding({
          owner_type: row.owner_type,
          owner_id: row.owner_id,
          model: targetModel,
          dim: targetDim,
          normalize: 1,
          content_hash: hash,
          vector: vectors[index],
          created_at: nowFn(),
        })
        result.embedded += 1
      } catch (error) {
        result.failed += 1
        result.errors.push({
          ...failure('EMBED_UPSERT_FAILED', error),
          owner_type: row.owner_type, owner_id: row.owner_id,
        })
      }
    }
  }

  // Step 4: atomic identity switch only when ALL embeddable rows are fresh.
  try {
    const final = embeddingStatus(store, { model: targetModel, dim: targetDim })
    const complete = result.failed === 0 && final.total >= 0 && final.fresh === final.total
    if (complete) {
      store.transaction(() => {
        if (typeof store.clearEmbeddings === 'function') {
          store.clearEmbeddings({ exceptModel: targetModel, exceptDim: targetDim })
        }
        store.setEmbeddingMeta({
          model_id: targetModel,
          dim: targetDim,
          metric: 'cosine',
          normalize: 1,
          status: 'ready',
          total_rows: final.total,
          embedded_rows: final.total,
          last_error: null,
          updated_at: nowFn(),
        })
      })
      result.switched = true
      result.status = 'ready'
    } else {
      const lastError = result.errors.length > 0
        ? `${result.errors[0].code}: ${result.errors[0].message}`.slice(0, 300)
        : null
      store.setEmbeddingMeta({
        status: 'rebuilding',
        total_rows: final.total,
        embedded_rows: final.fresh,
        last_error: lastError,
        updated_at: nowFn(),
      })
      result.status = 'rebuilding'
    }
  } catch (error) {
    result.errors.push(failure('EMBED_FINALIZE_FAILED', error))
    result.status = 'rebuilding'
    try {
      store.setEmbeddingMeta({
        status: 'rebuild_required',
        last_error: `${error?.code ?? 'EMBED_FINALIZE_FAILED'}: ${String(error?.message ?? error)}`.slice(0, 300),
        updated_at: nowFn(),
      })
    } catch { /* health visibility is best effort here */ }
  }
  return result
}

/**
 * Mark an embeddings rebuild as required (semantic route off) while keeping
 * the old meta identity. Used by `reindex --category=embeddings` before it
 * clears the derived rows.
 */
export function markEmbeddingRebuildRequired(store, { model, dim, now = Date.now, lastError = null } = {}) {
  const nowFn = typeof now === 'function' ? now : () => Number(now)
  const before = safeMeta(store)
  const patch = {
    status: 'rebuild_required',
    updated_at: nowFn(),
    ...(lastError === null ? {} : { last_error: String(lastError).slice(0, 300) }),
  }
  if (!before) {
    patch.model_id = String(model ?? DEFAULT_EMBED_MODEL)
    patch.dim = positiveInt(dim, DEFAULT_EMBED_DIM)
    patch.metric = 'cosine'
    patch.normalize = 1
  }
  return store.setEmbeddingMeta(patch)
}

/**
 * Clear every derived embedding row and mark the index rebuild_required.
 * Caller must hold the WriterLease / active lifecycle check.
 */
export function resetEmbeddings(store, { model, dim, now = Date.now } = {}) {
  return store.transaction(() => {
    store.clearEmbeddings({})
    return markEmbeddingRebuildRequired(store, { model, dim, now })
  })
}
