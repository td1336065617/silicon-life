/**
 * v2.57.0 拉模式只读工具 life_recall（默认关）.
 *
 * 设计原则（FR-35 的反转开关）：默认仍是 push —— 主模型不用调记忆工具，
 * 由 pre-step 自动召回；打开 ui-settings `recallPullTool`（或 env
 * LIFE_RECALL_PULL_TOOL=1）后，bundle 额外注册这个**只读**工具，模型可以
 * 在需要时自己查一段记忆。它只做 query → core.recall → guard 过滤 → 至多
 * 3 条带时间/场景抬头的文本，不写库、不记录 trace 之外的任何东西，不返回
 * 被 guard（绝不提/隐私）命中的条目（guard 读失败时 fail closed：整体拒绝）。
 */
import { readGuardsFresh, filterGuarded } from '../life-core/recall-guard.mjs'
import { buildRecallSceneHeader } from '../life-core/recall-scene.mjs'
import { getSessionMemoryMode } from '../life-core/session-modes.mjs'
import { bestGistsForEpisodes } from '../life-core/episode-gists.mjs'
import { pickRecallGranularity } from '../life-core/recall-granularity.mjs'

export const RECALL_TOOL_NAME = 'life_recall'

export const RECALL_TOOL_LIMITS = Object.freeze({
  maxItems: 3,
  maxQueryChars: 200,
  maxItemChars: 400,
  maxTotalChars: 1200,
})

export const RECALL_TOOL_DESCRIPTION = 'Search this subject\'s own memory (episodes and long-term entries) on demand. Read-only: returns at most 3 short excerpts, each prefixed with a 〔when · scene〕 header. Use it only when you need to recall something the conversation did not include; the normal automatic recall is still on.'

const RECALL_TOOL_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    query: { type: 'string', description: 'What to recall, in a short natural-language query.' },
    limit: { type: 'integer', description: 'How many memories to return (1–3; default 3).' },
  },
  required: ['query'],
})

const RECALL_TOOL_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    query: { type: 'string' },
    count: { type: 'integer' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          kind: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['id', 'kind', 'text'],
      },
    },
    note: { type: 'string' },
    error: {
      type: 'object',
      additionalProperties: false,
      properties: { code: { type: 'string' }, message: { type: 'string' } },
      required: ['code', 'message'],
    },
  },
  required: ['ok'],
})

function clipText(value, max) {
  const text = String(value ?? '').trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

function cleanQuery(value) {
  return clipText(value, RECALL_TOOL_LIMITS.maxQueryChars)
}

function cleanLimit(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return RECALL_TOOL_LIMITS.maxItems
  return Math.max(1, Math.min(RECALL_TOOL_LIMITS.maxItems, Math.trunc(n)))
}

/** 给一条命中算「何时 · 场景」抬头（只读标签，找不到就只剩时间）。 */
function hitHeader(store, subjectId, hit, { now, tz }) {
  try {
    let episode = null
    if (hit?.source_kind === 'episode') {
      if (typeof store.getEpisode === 'function') episode = store.getEpisode(hit.id)
    } else {
      // memory_entry：从 evidence_refs 的 episode:<id> 继承时间/场景
      try {
        const row = store.db.prepare('SELECT evidence_refs_json FROM memory_entries WHERE id = ? AND subject_id = ?')
          .get(hit.id, subjectId)
        const refs = row?.evidence_refs_json ? JSON.parse(row.evidence_refs_json) : []
        const ref = (Array.isArray(refs) ? refs : []).find((item) => typeof item === 'string' && item.startsWith('episode:'))
        if (ref && typeof store.getEpisode === 'function') episode = store.getEpisode(ref.slice('episode:'.length))
      } catch { episode = null }
    }
    const createdAt = episode?.created_at ?? hit?.created_at ?? null
    let scene = ''
    try {
      if (typeof store.listTagsForOwners === 'function') {
        const ownerKind = hit?.source_kind === 'memory_entry' ? 'memory_entry' : 'episode'
        const owners = [[ownerKind, hit.id]]
        if (episode?.id) owners.push(['episode', episode.id])
        const rows = store.listTagsForOwners(subjectId, owners, { includeRetired: false }) ?? []
        for (const dim of ['scene', 'topic', 'entity']) {
          const found = rows.find((row) => row.dim === dim && typeof row.value === 'string' && row.value.trim().length > 0)
          if (found) { scene = found.value.trim(); break }
        }
      }
    } catch { scene = '' }
    return buildRecallSceneHeader({ createdAt, scene, now, tz })
  } catch { return '' }
}

/**
 * @param {{core: {recall: Function}, store: object, subjectId?: string, now?: () => number, tz?: string}} deps
 */
export function createRecallTool({ core, store, subjectId = 'default', now = () => Date.now(), tz } = {}) {
  if (!core || typeof core.recall !== 'function') throw new TypeError('createRecallTool requires core.recall')
  if (!store) throw new TypeError('createRecallTool requires a store')
  return {
    name: RECALL_TOOL_NAME,
    host: 'independent',
    description: RECALL_TOOL_DESCRIPTION,
    parameters: RECALL_TOOL_PARAMETERS,
    output: {
      schema: RECALL_TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => {
        const lines = []
        if (!value?.ok) {
          lines.push(`${RECALL_TOOL_NAME} failed: ${value?.error?.code ?? 'ERROR'} - ${value?.error?.message ?? 'unknown error'}`)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (!Array.isArray(value.items) || value.items.length === 0) {
          lines.push(`${RECALL_TOOL_NAME}: 没有想起相关的记忆。`)
        } else {
          lines.push(`${RECALL_TOOL_NAME}: ${value.items.length} 条（只读，带时间/场景抬头）`)
          for (const item of value.items) lines.push(`- ${item.text}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args, exec) => {
      exec?.signal?.throwIfAborted?.()
      const query = cleanQuery(args?.query)
      if (!query) {
        return { ok: false, error: { code: 'query_required', message: 'query must be a non-empty string' } }
      }
      const limit = cleanLimit(args?.limit)
      let hits = []
      try {
        const recalled = await core.recall(query, { budget: limit, subjectId, now: now() })
        hits = (Array.isArray(recalled) ? recalled : []).slice(0, limit)
      } catch (error) {
        return { ok: false, query, error: { code: 'recall_failed', message: clipText(error?.message ?? error, 200) } }
      }
      try {
        const guards = readGuardsFresh(store, subjectId)
        hits = filterGuarded(hits, guards).kept.slice(0, limit)
      } catch {
        // fail closed：读不到 guard 就不给任何内容
        return { ok: false, query, error: { code: 'guard_unavailable', message: 'recall guard read failed; refusing to return memories' } }
      }
      // v2.58.0 会话级记忆档位也管拉模式：work 只给有 gist 的 episode（不回退原文、不带
      // memory_entries），long 只用原文（命中内容本来就是原文，不替换 gist），all 现状。
      try {
        const sid = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : null
        const memoryMode = sid ? getSessionMemoryMode(store.db, { subjectId, sessionId: sid }) : 'all'
        if (memoryMode === 'work') {
          let gists = new Map()
          try {
            const episodeIds = hits.filter((hit) => hit?.source_kind === 'episode').map((hit) => String(hit.id))
            if (episodeIds.length > 0) gists = bestGistsForEpisodes(store.db, { subjectId, episodeIds })
          } catch { gists = new Map() }
          hits = hits
            .filter((hit) => hit?.source_kind === 'episode' && gists.has(String(hit.id)))
            .map((hit) => {
              const pick = pickRecallGranularity({ gist: gists.get(String(hit.id)), raw: hit.content, intent: 'gist' })
              return { ...hit, content: pick.content }
            })
        }
      } catch { /* best effort: 读档位失败按 all（不改 hits） */ }
      const at = now()
      const items = []
      let total = 0
      for (const hit of hits) {
        if (!hit || hit.id === undefined || hit.id === null) continue
        const header = hitHeader(store, subjectId, hit, { now: at, tz })
        const body = clipText(hit.content, RECALL_TOOL_LIMITS.maxItemChars)
        if (!body) continue
        const text = clipText(`${header}${body}`, RECALL_TOOL_LIMITS.maxTotalChars)
        if (total + text.length > RECALL_TOOL_LIMITS.maxTotalChars && items.length > 0) break
        total += text.length
        items.push({
          id: String(hit.id),
          kind: hit.source_kind === 'memory_entry' ? 'memory_entry' : 'episode',
          text,
        })
      }
      return {
        ok: true, query, count: items.length, items,
        ...(items.length === 0 ? { note: '这段我没印象。' } : {}),
      }
    },
  }
}
