/**
 * B1 adapter: talk to a DSH LLM stream function. The host plugin supplies
 * ctx.llm.stream and the fixed provider/model; tests supply a fake stream.
 */
function parseJson(text, fallback) {
  const cleaned = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  try { return JSON.parse(cleaned) } catch { return fallback }
}

/**
 * v2.20: extract a JSON value from a model reply that may wrap it in prose or
 * a fenced block. Returns null when nothing parses (caller counts it as
 * invalid_output). `parseJson` stays strict for the older callers.
 */
export function extractJsonValue(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try { return JSON.parse(unfenced) } catch { /* scan below */ }
  for (const [open, close] of [['[', ']'], ['{', '}']]) {
    const start = unfenced.indexOf(open)
    if (start < 0) continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < unfenced.length; i += 1) {
      const ch = unfenced[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === open) depth += 1
      else if (ch === close) {
        depth -= 1
        if (depth === 0) {
          try { return JSON.parse(unfenced.slice(start, i + 1)) } catch { break }
        }
      }
    }
  }
  return null
}

// v2.20: a model may answer {"ops":[...]} instead of a bare array; unwrap the
// common wrappers before handing the value to validateAbstractOps.
export function unwrapOpsValue(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') {
    for (const key of ['ops', 'operations', 'result']) {
      if (Array.isArray(value[key])) return value[key]
    }
  }
  return value
}

export class DshModelAdapter {
  constructor({ stream, provider, model, maxTokens = 1200, timeoutMs = 30000, maxRetries = 0, pricing = null, egress = null, egressMode = 'record', egressCoverage = null, temperature = null }) {
    if (typeof stream !== 'function') throw new Error('DshModelAdapter requires stream')
    this.stream = stream
    this.provider = provider
    this.model = model
    this.maxTokens = maxTokens
    this.timeoutMs = timeoutMs
    this.maxRetries = maxRetries
    this.temperature = temperature
    this.pricing = pricing
    this.lastUsage = null
    this.lastCostUsd = 0
    this.egress = egress
    this.egressMode = egressMode
    this.egressCoverage = egressCoverage
    this.lastEgress = null
  }

  async complete(prompt, system = '', surface = 'background_encoding') {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this.egress) {
        this.lastEgress = this.egress.decide({ mode: this.egressMode })
        if (!this.lastEgress.allowed) throw new Error(`egress denied: ${this.lastEgress.reason}`)
      }
      let outboundPrompt = prompt
      if (this.egressCoverage) {
        this.lastEgress = this.egressCoverage.decide({
          mode: this.egressMode,
          surface,
          units: [{ id: 'prompt', text: prompt, originType: 'user_direct', trustLevel: 'trusted_user', sensitivity: 'normal', sourceKind: 'user_direct' }],
        })
        if (!this.lastEgress.allowed) throw new Error(`egress denied: ${this.lastEgress.reason}`)
        if (Array.isArray(this.lastEgress.outbound) && typeof this.lastEgress.outbound[0] === 'string') outboundPrompt = this.lastEgress.outbound[0]
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('LIFE_MODEL_TIMEOUT')), this.timeoutMs)
      const options = {
        provider: this.provider,
        model: this.model,
        maxTokens: this.maxTokens,
        purpose: 'life-core',
        signal: controller.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: outboundPrompt }] }],
        ...(system ? { system } : {}),
        ...(this.temperature !== null && this.temperature !== undefined ? { temperature: this.temperature } : {}),
      }
      let text = ''
      try {
        for await (const chunk of this.stream(options)) {
          if (chunk?.type === 'text-delta') text += chunk.text ?? ''
          else if (chunk?.type === 'usage') {
            this.lastUsage = chunk.usage ?? null
            this.lastCostUsd = this.estimateCost(this.lastUsage)
          }
        }
        return text
      } catch (error) {
        if (attempt >= this.maxRetries || String(error?.message ?? error).includes('LIFE_MODEL_TIMEOUT')) throw error
      } finally {
        clearTimeout(timer)
      }
    }
    throw new Error('LIFE_MODEL_RETRY_EXHAUSTED')
  }

  estimateCost(usage = this.lastUsage) {
    if (!usage || !this.pricing) return 0
    return ((usage.inputTokens ?? 0) * (this.pricing.inputPerMillion ?? 0)
      + (usage.outputTokens ?? 0) * (this.pricing.outputPerMillion ?? 0)) / 1_000_000
  }

  async extractCandidates(episode) {
    const prompt = `从下一条经历中抽取候选记忆，只返回 JSON 数组；每项包含 kind/content/confidence。不要编造没有出现的信息。`
      + `若这段经历有值得留下的总结或教训，可另给最多 2 条：kind 写 "episode_summary"，payload 为 {"gistKind":"summary|lesson|other"}，`
      + `content 是一句总结或经验（120 字以内）；没有就不给。\n经历：${episode.content}`
    const value = parseJson(await this.complete(prompt, '你是记忆编码器。只返回 JSON。', 'background_encoding'), [])
    return Array.isArray(value) ? value.filter((item) => item && typeof item.content === 'string') : []
  }

  async writeDiary({ day, episodes }) {
    const prompt = `写一段第一人称日记，必须出现“我”，300字以内，有选择、不逐字复述、不强化依恋或负罪感。日期 ${day}。材料：\n${episodes.map((e) => `- ${e.content}`).join('\n')}`
    return (await this.complete(prompt, '你是日记作者。只写日记正文。', 'background_diary')).trim()
  }

  async reflect({ day, diaries, prospective, previousState }) {
    const prompt = `基于最近日记、未完成事项和当前自状态做一次安静反思，只返回 JSON：{"text":"...","selfState":"...","diff":{}}。不要因为单次冲突改写关系。日期 ${day}。日记：${JSON.stringify(diaries)}；未完成：${JSON.stringify(prospective)}；当前自状态：${previousState}`
    const value = parseJson(await this.complete(prompt, '你是反思器。只返回 JSON。', 'background_reflection'), {})
    return { text: typeof value.text === 'string' ? value.text : '', selfState: value.selfState, diff: value.diff ?? {} }
  }

  async consolidate({ candidates }) {
    const prompt = `对以下候选做合并/去重/衰减判断，只返回 JSON：{"promote":[id],"reject":[id]}。宁可保守，不要臆造。候选：${JSON.stringify(candidates.map((c) => ({ id: c.id, kind: c.kind, content: c.content, confidence: c.confidence })))}`
    const value = parseJson(await this.complete(prompt, '你是记忆巩固器。只返回 JSON。', 'background_encoding'), {})
    return { promote: Array.isArray(value.promote) ? value.promote : [], reject: Array.isArray(value.reject) ? value.reject : [] }
  }

  /**
   * FR-21 quiet-organize ("sleep") abstract stage. The model only chooses
   * OPERATIONS — never entry bodies: it receives short summaries (not full
   * text) and may answer only a JSON array of
   * `{op:'add'|'merge'|'supersede', targetId?, sourceIds, gist?}`.
   * `gist` (<=120 chars) is the only model-authored text and is accepted only
   * for `add` after the code-side evidence/instruction checks.
   * Returns the parsed value (null on malformed JSON); `sleep.mjs` validates
   * each operation and counts rejections instead of throwing.
   */
  async abstract({ candidates = [], entries = [], maxSummary = 120, maxTokens = 900 } = {}) {
    const short = (value) => {
      const text = String(value ?? '').replace(/\s+/g, ' ').trim()
      return text.length > maxSummary ? `${text.slice(0, maxSummary)}…` : text
    }
    const payload = {
      candidates: candidates.map((item) => ({
        id: item.id, kind: item.kind, summary: short(item.summary ?? item.content), episodeIds: item.episodeIds ?? [],
      })),
      entries: entries.map((item) => ({
        id: item.id, kind: item.kind, summary: short(item.summary ?? item.content),
        episodeIds: item.episodeIds ?? [], tier: item.tier ?? 'standard',
      })),
    }
    const prompt = [
      '离线巩固/整理：以下是候选与长期条目的短摘要。只输出一个 JSON 数组（以 [ 开头、以 ] 结尾），不要代码块、不要解释、不要多余的字。',
      '每项只允许：{"op":"add"|"merge"|"supersede","targetId":string?,"sourceIds":[string],"gist":string?}。',
      'add 可带 gist（≤120字，且需至少两个不同 episode 支撑）；merge/supersede 的正文由程序组装，不要输出正文。',
      'sourceIds 只能引用下面列出的 id；不要编造。没有把握就返回 []。',
      JSON.stringify(payload),
    ].join('\n')
    const text = await this.complete(prompt, '你是记忆离线巩固/整理器。只返回 JSON 数组，不写正文。', 'background_sleep')
    return unwrapOpsValue(extractJsonValue(text))
  }
}
