/**
 * recall-reconstruct.mjs — v0.9 batch 4 (FR-35 / D4).
 *
 * Recall reconstruction presentation: the model is only given first-person
 * impressions of L1 live memories. It gets **no archive lookup tool** (no new
 * tool is registered) and must not claim it "looked something up". L2 sources
 * and L3 archives (`episodes`) stay on the owner side.
 *
 *  - `RECALL_PROMPT_RULE`: fixed rule sentence injected inside `<life-recall>`;
 *    it never becomes part of an entry's body text.
 *  - `RECALL_ABSENCE_SAMPLE`: allowed reply when nothing came to mind.
 *  - `FORBIDDEN_RECALL_CLAIMS` / `scanRecallText`: before injection, any
 *    candidate (or the composed shell) matching a lookup claim is suppressed;
 *    `filterReconstructItems` drops matching items with reason
 *    `forbidden_claim` (fail closed — nothing forbidden ever reaches the prompt).
 *  - `reconstructImpression`: tier wording for the owner-facing reconstruction
 *    path. Archive-only hits (`source_kind='episode'`) never get `stable`;
 *    their tier starts at `assoc` (`assoc` or `uncertain`).
 *  - Thresholds and demotion rules stay with `trust-gate.mjs`
 *    (`GATE_ADMISSION_V1.minRelevance=0.50`, 3 / 1200 / 800, corrected /
 *    conflict demotion); `derived_summary` remains `injectable=0`.
 */
import {
  impressionFor, IMPRESSION_VERSION, IMPRESSION_TIERS,
  GATE_ADMISSION_V1,
} from './trust-gate.mjs'

export const RECALL_PROMPT_RULE = '这些是按印象给出的旧记忆；没给到的就是没想起来——不要说"我查了/记录显示"，可以直接说"这段我没印象"。条目前的〔……〕抬头是那时的时间/场景；数字、版本号、名字属于那个场景，别和别的场景混。'
export const RECALL_ABSENCE_SAMPLE = '这段我没印象。'
/**
 * FR-35 / FR-43 (v1.0 batch 2): forbidden lookup claims AND internal
 * machinery words (enum names, table names, score fields) never reach the
 * injected body. Chinese wording stays the original claim list.
 */
export const FORBIDDEN_RECALL_CLAIMS = /我查了|我查过|记录显示|数据库|档案|检索到|never_mention|time_band|timeBand|recall_guards|context_tags|context_vocab|contextScore|finalScore|hybridScore|originalRank|newRank|weight_multiplier|owner_kind|target_kind|recall_traces|encoding_candidates|memory_entries|derived_from|context-v1|hybrid-v1|SCORING_CONTEXT_V1|hybridVersion|item_groups|document_versions|documents_fts|document_proposals|entity_aliases|relation_evidence|graph_extraction_candidates|graph_extraction_runs|\b(?:state|dim|policy|source|tier|owner_kind|target_kind|time_band|ownerKind|targetKind)\b\s*[:=]\s*["']?(?:morning|forenoon|afternoon|evening|late|warmth|frustration|worry|relief|uncertain|private|never_mention)\b|\b(?:from|into|join|table)\s+(?:documents|entities|relations|groups)\b|\b(?:documents|entities|relations|groups)_[a-z0-9_]+\b/

/** Gate limits (unchanged from v0.8): 3 items / 1200 chars / 800 tokens. */
export const RECALL_GATE_LIMITS = Object.freeze({
  maxItems: 3,
  maxChars: 1200,
  maxTokens: 800,
  minRelevance: GATE_ADMISSION_V1.minRelevance,
})

export const RECALL_SOURCE_KINDS = Object.freeze(['memory_entry', 'episode'])
export const RECALL_TIERS = IMPRESSION_TIERS

/**
 * Scan one text for forbidden "I looked it up" claims.
 * @returns {{ok: boolean, hits: string[]}}
 */
export function scanRecallText(text) {
  const value = String(text ?? '')
  if (value.length === 0) return { ok: true, hits: [] }
  const hits = []
  const pattern = new RegExp(FORBIDDEN_RECALL_CLAIMS.source, 'g')
  let match = pattern.exec(value)
  while (match !== null) {
    hits.push(match[0])
    match = pattern.exec(value)
  }
  const uniqueHits = [...new Set(hits)]
  return { ok: uniqueHits.length === 0, hits: uniqueHits }
}

/**
 * Drop selected items whose content would make the model claim a lookup.
 * The matching items are reported (never injected) with
 * `reason: 'forbidden_claim'`.
 *
 * @param {Array<object>} items gated selected items (`{id, content, ...}`)
 * @returns {{kept: object[], suppressed: Array<{id:string|null, reason:string, hits:string[]}>}}
 */
export function filterReconstructItems(items = []) {
  const kept = []
  const suppressed = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    const scan = scanRecallText(item.content ?? '')
    if (scan.ok) {
      kept.push(item)
      continue
    }
    suppressed.push({ id: item.id ?? null, reason: 'forbidden_claim', hits: scan.hits })
  }
  return { kept, suppressed }
}

/**
 * Tiered impression for a reconstruction item. Archive-only items
 * (`source_kind='episode'`) can never be `stable` (they start at `assoc`), and
 * corrected / conflicting / derived items keep the v0.8 demotion rules.
 * Delegates to `impressionFor` so thresholds stay in one place.
 */
export function reconstructImpression(item = {}, options = {}) {
  const sourceKind = item.source_kind ?? item.sourceKind ?? 'episode'
  return impressionFor({ ...item, source_kind: sourceKind }, options)
}

/** Whether a set of selected items contains any L1 live-memory entry. */
export function hasLiveEntryHit(items = []) {
  return (Array.isArray(items) ? items : [])
    .some((item) => (item?.source_kind ?? item?.sourceKind ?? 'episode') === 'memory_entry')
}

/** Build the `<life-recall>` shell: fixed rule + tier tags + impression body. */
export function buildRecallShell({ text = '', tags = [], rule = RECALL_PROMPT_RULE } = {}) {
  const lines = []
  if (rule) lines.push(rule)
  const tagList = (Array.isArray(tags) ? tags : []).filter((tag) => typeof tag === 'string' && tag.length > 0)
  if (tagList.length > 0) lines.push(tagList.join(' '))
  const body = String(text ?? '')
  if (body.length > 0) lines.push(body)
  return `<life-recall>\n${lines.join('\n')}\n</life-recall>`
}

export { IMPRESSION_VERSION, IMPRESSION_TIERS }
