/**
 * relationship-events.mjs — v2.41.0「D4 关系事件账本 + 归因」。
 *
 * 参考调研报告《硅基生命-心情与亲密度调研.md》§4 D4（persona_mind 的事件
 * ledger、emotion_targeting 的 bot/self/other 归因；只借设计不抄代码）：
 *   - 六类事件：thanks / apology / share_self / return_next_day / insult_real / insult_joke
 *   - 同一件事只记一次：UNIQUE(subject_id, person_id, kind, day, evidence_ref)
 *   - 每天净变动 cap：同一本地日里，同一人的净 delta 封顶 ±RELATIONSHIP_EVENT_RULES.dailyCap
 *   - 真骂 vs 玩笑：规则（哈哈哈 / 狗头 / 开玩笑 / 逗你 → 玩笑）
 *   - 只记事件本身（kind / delta / evidence_ref），不落原文
 *   - 给 people-weight 的「关系 20」供数（正向事件数）
 *
 * 缺表 / 缺列（老 schema）时全部 best effort：记录返回 { ok:false }，列表返回 []。
 */
import { randomUUID } from 'node:crypto'

export const RELATIONSHIP_EVENT_KINDS = Object.freeze({
  thanks: Object.freeze({ delta: 2, label: '道谢' }),
  apology: Object.freeze({ delta: 2, label: '道歉' }),
  share_self: Object.freeze({ delta: 1, label: '分享自己' }),
  return_next_day: Object.freeze({ delta: 1, label: '隔天还回来' }),
  insult_joke: Object.freeze({ delta: 0, label: '玩笑话' }),
  insult_real: Object.freeze({ delta: -4, label: '真骂' }),
})

export const RELATIONSHIP_EVENT_RULES = Object.freeze({
  dailyCap: 6,
  maxDelta: 5,
  maxRowsPerDay: 24,
  evidenceMaxChars: 160,
  listLimit: 50,
})

export const RELATIONSHIP_EVENT_SOURCES = Object.freeze(['capture', 'process:sentiment', 'ui'])

const THANKS_WORDS = Object.freeze(['谢谢', '感谢', '多谢', '谢啦', '谢了', 'thanks', 'thank you', 'thx'])
const APOLOGY_WORDS = Object.freeze(['对不起', '抱歉', '不好意思', '我错了', 'sorry'])
const SHARE_WORDS = Object.freeze(['我跟你说', '我跟你讲', '跟你说个', '和你说个', '告诉你个'])
const RETURN_WORDS = Object.freeze(['我回来了', '我又来了', '我又回来', '回来啦'])
const INSULT_WORDS = Object.freeze(['傻逼', '傻b', '傻比', '煞笔', '蠢货', '废物', '滚蛋', '滚开', '你滚', '去死', '闭嘴'])
const JOKE_MARKERS = Object.freeze(['哈哈', '嘻嘻', '嘿嘿', '开玩笑', '开个玩笑', '逗你', '逗你的', '狗头', 'doge', '233', '😂', '🤣', '（笑）', ':)', '：)'])

export function isRelationshipEventKind(kind) {
  return Object.prototype.hasOwnProperty.call(RELATIONSHIP_EVENT_KINDS, kind)
}

function includesAny(text, words) {
  for (const word of words) {
    if (word && text.includes(word)) return true
  }
  return false
}

export function localDayKey(ms) {
  const d = new Date(Number(ms) || 0)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * 规则识别一条文本里的事件（不调模型）。返回 { kind, delta } 或 null。
 * 优先级：辱骂（玩笑/真骂）> 道歉 > 道谢 > 分享自己 > 隔天回来。
 */
export function detectRelationshipEvent(text) {
  const body = String(text ?? '').toLowerCase()
  if (!body) return null
  if (includesAny(body, INSULT_WORDS)) {
    const joke = includesAny(body, JOKE_MARKERS)
    const kind = joke ? 'insult_joke' : 'insult_real'
    return { kind, delta: RELATIONSHIP_EVENT_KINDS[kind].delta, joke }
  }
  if (includesAny(body, APOLOGY_WORDS)) return { kind: 'apology', delta: RELATIONSHIP_EVENT_KINDS.apology.delta, joke: false }
  if (includesAny(body, THANKS_WORDS)) return { kind: 'thanks', delta: RELATIONSHIP_EVENT_KINDS.thanks.delta, joke: false }
  if (includesAny(body, SHARE_WORDS)) return { kind: 'share_self', delta: RELATIONSHIP_EVENT_KINDS.share_self.delta, joke: false }
  if (includesAny(body, RETURN_WORDS)) return { kind: 'return_next_day', delta: RELATIONSHIP_EVENT_KINDS.return_next_day.delta, joke: false }
  return null
}

/**
 * 情绪的目标归因（bot / self / other）：先规则，不分就 null。
 * 「你/您」→ 针对它（bot）；「他/她/他们/她们」→ 第三方（other）；
 * 只有第一人称 → self。只是粗分，不做心理推断。
 */
export function inferAffectTarget(text) {
  const body = String(text ?? '')
  if (!body) return null
  if (/(你|您|你们)/.test(body)) return 'bot'
  if (/(他|她|他们|她们)/.test(body)) return 'other'
  if (/我/.test(body)) return 'self'
  return null
}

/**
 * 找到这条文本对应的人物：优先命中名字/称呼的人，否则 owner，没有就 null。
 * 只读、best effort。
 */
export function resolveEventPersonId(db, { subjectId = 'default', text = '' } = {}) {
  if (!db || typeof db.prepare !== 'function') return null
  let rows = []
  try { rows = db.prepare('SELECT id, display_name, alias, is_owner FROM people WHERE subject_id = ?').all(subjectId) } catch { return null }
  if (!Array.isArray(rows) || rows.length === 0) return null
  const body = String(text ?? '')
  for (const row of rows) {
    for (const term of [row.display_name, row.alias]) {
      const t = String(term ?? '').trim()
      if (t.length >= 2 && body.includes(t)) return row.id
    }
  }
  const owner = rows.find((row) => Number(row.is_owner) === 1)
  return owner ? owner.id : null
}

/** 今天（本地日）这个人已记的 delta 合计。 */
export function relationshipEventsDaySum(db, { subjectId = 'default', personId, day }) {
  try {
    const row = db.prepare('SELECT COALESCE(SUM(delta), 0) AS n, COUNT(*) AS c FROM relationship_events WHERE subject_id = ? AND person_id = ? AND day = ?')
      .get(subjectId, personId, day)
    return { sum: Number(row?.n) || 0, count: Number(row?.c) || 0 }
  } catch { return { sum: 0, count: 0 } }
}

/**
 * 记一条关系事件（带去重 + 每日 cap）。db 可以是 LifeStore 或 DatabaseSync。
 * @returns {{ok:boolean, inserted?:boolean, code?:string, event?:object, capped?:boolean}}
 */
export function recordRelationshipEvent(handle, {
  subjectId = 'default', personId = '', kind, delta = undefined, evidenceRef = '', source = 'ui', now = Date.now(),
} = {}) {
  const db = handle?.db && typeof handle.db.prepare === 'function' ? handle.db : handle
  if (!db || typeof db.prepare !== 'function') return { ok: false, code: 'no_db' }
  if (!isRelationshipEventKind(kind)) return { ok: false, code: 'bad_kind' }
  const person = String(personId ?? '').trim()
  if (!person) return { ok: false, code: 'person_required' }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const baseDelta = RELATIONSHIP_EVENT_KINDS[kind].delta
  let nextDelta = delta === undefined || delta === null || delta === '' ? baseDelta : Number(delta)
  if (!Number.isFinite(nextDelta)) nextDelta = baseDelta
  nextDelta = Math.max(-RELATIONSHIP_EVENT_RULES.maxDelta, Math.min(RELATIONSHIP_EVENT_RULES.maxDelta, Math.round(nextDelta)))
  const day = localDayKey(nowMs)
  const src = String(source ?? 'ui').slice(0, 40)
  let ref = String(evidenceRef ?? '').trim().slice(0, RELATIONSHIP_EVENT_RULES.evidenceMaxChars)
  if (!ref) ref = `manual:${randomUUID()}`

  const dayState = relationshipEventsDaySum(db, { subjectId, personId: person, day })
  if (dayState.count >= RELATIONSHIP_EVENT_RULES.maxRowsPerDay) return { ok: false, code: 'daily_rows_cap' }
  let capped = false
  let outDelta = nextDelta
  if (outDelta !== 0) {
    const cap = RELATIONSHIP_EVENT_RULES.dailyCap
    const nextSum = dayState.sum + outDelta
    if (nextSum > cap) { outDelta = Math.max(0, cap - dayState.sum); capped = true }
    else if (nextSum < -cap) { outDelta = Math.min(0, -cap - dayState.sum); capped = true }
  }

  const id = `relev:${randomUUID()}`
  try {
    const result = db.prepare(`INSERT OR IGNORE INTO relationship_events
      (id, subject_id, person_id, kind, delta, evidence_ref, day, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, subjectId, person, kind, outDelta, ref, day, src, nowMs, nowMs)
    const inserted = result.changes === 1
    return {
      ok: true, inserted, capped,
      event: { id, subjectId, personId: person, kind, delta: outDelta, evidenceRef: ref, day, source: src, createdAt: nowMs },
    }
  } catch {
    return { ok: false, code: 'db_error' }
  }
}

/** 最近的关系事件（新 → 旧）。缺表 → []。 */
export function listRelationshipEvents(db, { subjectId = 'default', personId = null, limit = RELATIONSHIP_EVENT_RULES.listLimit } = {}) {
  if (!db || typeof db.prepare !== 'function') return []
  const n = Math.max(1, Math.min(200, Number(limit) || RELATIONSHIP_EVENT_RULES.listLimit))
  try {
    if (personId) {
      return db.prepare('SELECT * FROM relationship_events WHERE subject_id = ? AND person_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
        .all(subjectId, String(personId), n)
    }
    return db.prepare('SELECT * FROM relationship_events WHERE subject_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(subjectId, n)
  } catch { return [] }
}

/** 正向事件数（给 people-weight 的 bond 用）。 */
export function positiveRelationshipEventCount(db, { subjectId = 'default', personId = '' } = {}) {
  if (!db || typeof db.prepare !== 'function' || !personId) return 0
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM relationship_events WHERE subject_id = ? AND person_id = ? AND delta > 0').get(subjectId, personId)?.n ?? 0)
  } catch { return 0 }
}
