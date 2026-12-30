/**
 * pinned-snapshot.mjs — v2.38.0 owner 钉住的条目 + owner 人物卡 → 稳定文本块.
 *
 * 参考 iMMIQ/fatfish SPEC §6/§8 的「Segment-Pinned Memory Snapshot / pinned notes
 * 永不过期、永远在 snapshot 里」：
 *   - owner 钉住的条目 = v2.20 pinMemoryEntry 的产物
 *     （memory_entries: status='active' AND injectable=1 AND tier='core'
 *      AND derivation='direct'），按 importance/strength 取前 N；
 *   - owner 人物卡 = v2.35 people: is_owner=1（display_name/alias/relation/note）。
 *     v2.39.0 两段化：static_note（稳定事实，常驻）与 dynamic_note（近期活动）。
 * 两者合成一个文本块，由 capture.js 注册成 DSH 系统提示词段（life:pinned，
 * order 10160，在 life:persona 10150 之后、persona suffix 10200 之前）。
 * 内容只在 pin / owner 真的变了才变 → 前缀缓存友好；没有内容就不出块。
 *
 * 只读、确定性、best effort：缺表/缺列/坏数据都静默降级成「没有」。
 */
import { displayBandForPerson, resolveRelationDisplaySettings } from './people-rules.mjs'

export const PINNED_SNAPSHOT = Object.freeze({
  maxPinnedEntries: 6,
  maxEntryChars: 80,
  maxOwnerChars: 300,
  maxChars: 600,
})

function clean(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()
}

function clip(text, max) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  return s.slice(0, Math.max(0, max - 1)) + '…'
}

/**
 * Read the pinned snapshot for one subject.
 * @param {object} store LifeStore-like object with `.db` and optional getPersonOwner.
 * @param {string} subjectId
 * @returns {{entries: Array<{id: string, content: string}>, owner: object|null}}
 */
export function loadPinnedSnapshot(store, subjectId = 'default') {
  let entries = []
  try {
    const rows = store?.db?.prepare(
      `SELECT id, content FROM memory_entries
       WHERE subject_id = ? AND status = 'active' AND injectable = 1
         AND tier = 'core' AND derivation = 'direct'
       ORDER BY COALESCE(importance, 0) DESC, COALESCE(strength, 0) DESC, id ASC
       LIMIT ?`,
    ).all(subjectId, PINNED_SNAPSHOT.maxPinnedEntries)
    entries = (Array.isArray(rows) ? rows : []).map((row) => ({
      id: String(row.id),
      content: String(row.content ?? ''),
    }))
  } catch { entries = [] }
  let owner = null
  try {
    owner = typeof store?.getPersonOwner === 'function' ? store.getPersonOwner(subjectId) : null
  } catch { owner = null }
  return { entries, owner }
}

/**
 * Render the stable pinned text block (deterministic). No content → ''.
 * @param {{entries?: Array<{content?: string}>, owner?: object|null}} snapshot
 */
export function buildPinnedSectionText({ entries = [], owner = null, settings = null } = {}) {
  const lines = []
  const list = Array.isArray(entries) ? entries : []
  for (const entry of list.slice(0, PINNED_SNAPSHOT.maxPinnedEntries)) {
    const content = clean(clip(clean(entry?.content), PINNED_SNAPSHOT.maxEntryChars))
    if (content) lines.push('- ' + content)
  }
  if (owner && typeof owner === 'object') {
    const name = clean(owner.displayName ?? owner.display_name ?? '')
    const parts = []
    if (name) parts.push(name)
    if (owner.alias) parts.push('称呼：' + clean(owner.alias))
    if (owner.relation) parts.push('关系：' + clean(owner.relation))
    // v2.40.0 D1 → v2.69.1：此刻关系档位改走展示档位解析（owner → 专属联结：label/tone/address/proactiveCareLimit 6）。
    // settings 由 capture.js 传 relationDisplay；旧调用不带 settings → 默认设置（向后兼容）。
    try {
      const rel = settings ?? resolveRelationDisplaySettings(null, process.env)
      // 这里传进来的就是 owner 人物卡（loadPinnedSnapshot 的 owner 段）→ 显式按 owner 解析。
      const band = displayBandForPerson(owner, { settings: rel, isOwner: true })
      parts.push('此刻关系档位：' + band.name)
      // v2.42.0 审计 P1-3: D1 阶段规则字段接线（称呼备选 / 玩笑 / 追问 / 提旧事 / 主动上限）。
      try {
        const rules = []
        if (Array.isArray(band.address) && band.address.length > 0) rules.push('称呼可用 ' + band.address.join('/'))
        if (band.allowPlayfulJokes) rules.push('可以开玩笑')
        if (band.allowFollowup) rules.push('可以追问')
        if (band.allowMemoryMention) rules.push('可以提起以前的事')
        rules.push(band.proactiveCareLimit > 0 ? `每天主动关心 ≤${band.proactiveCareLimit} 条` : '不主动上门')
        parts.push('相处：' + rules.join('；'))
        if (band.tone) parts.push('语气：' + clean(band.tone))
      } catch { /* best effort */ }
    } catch { /* best effort */ }
    if (owner.note) parts.push('备注：' + clean(owner.note))
    const staticNote = clean(owner.staticNote ?? owner.static_note ?? '')
    const dynamicNote = clean(owner.dynamicNote ?? owner.dynamic_note ?? '')
    if (staticNote) parts.push('稳定：' + staticNote)
    if (dynamicNote) parts.push('近期：' + dynamicNote)
    if (owner.externalId ?? owner.external_id) parts.push('ID：' + clean(owner.externalId ?? owner.external_id))
    if (parts.length > 0) {
      const card = clip('主人：' + parts.join('；'), PINNED_SNAPSHOT.maxOwnerChars)
      lines.push(card)
    }
  }
  if (lines.length === 0) return ''
  const body = [
    '<life-pinned>',
    '以下是主人钉住、要一直记着的内容（固定事实；和当前对话冲突时以当前对话为准）：',
    ...lines,
    '</life-pinned>',
  ].join('\n')
  if (body.length <= PINNED_SNAPSHOT.maxChars) return body
  return body.slice(0, Math.max(0, PINNED_SNAPSHOT.maxChars - '…\n</life-pinned>'.length)) + '…\n</life-pinned>'
}
