/**
 * v2.26.0 形象图自动识别：把上传的形象图交给本机可用的视觉通道，生成 ≤120 字的
 * 外观描述（appearance 文本），填进 3210 的「外观」框，用户可手动改再保存。
 *
 * 通道：千问 token-plan 的 OpenAI 兼容接口，模型 deepseek-v4.1-flash-1214
 * （DSH 的 provider 配置里声明 input: [text, image]；2026-12-29 实测能看图）。
 * 该模型会先花 reasoning tokens 再输出正文，所以 max_tokens 给 2000（给 200 时
 * 正文是空的）。
 * 密钥读取顺序：显式 key → 环境变量 LIFE_VISION_KEY → ~/.dsh/.credentials.yaml
 * 的 refs.QIANWEN_API_KEY（只读，绝不打印）。
 * 不可用/失败时返回 { ok: false, error }，调用方降级为「请手工填写」。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const IDENTITY_VISION_URL = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/chat/completions'
export const IDENTITY_VISION_MODEL = 'deepseek-v4.1-flash-1214'
export const IDENTITY_VISION_PROMPT = '用不超过100字中文描述图里角色的外观（发色、服装、特征、气质）。只输出描述本身，不要引号或前缀。'
export const IDENTITY_VISION_MAX_CHARS = 120

/** 从 ~/.dsh/.credentials.yaml 的 refs 段读 QIANWEN_API_KEY；读不到返回 ''。 */
export function readVisionKey(file = join(homedir(), '.dsh', '.credentials.yaml')) {
  try {
    const text = readFileSync(file, 'utf8')
    const match = text.match(/^\s+QIANWEN_API_KEY:\s*["']?([^\s"']+)["']?\s*$/m)
    return match ? match[1] : ''
  } catch {
    return ''
  }
}

/** 模型输出 → 一行外观文本：去首尾引号/前缀、折叠空白、截到 maxChars 字。 */
export function normalizeAppearanceText(raw, maxChars = IDENTITY_VISION_MAX_CHARS) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim()
  const cleaned = s
    .replace(/^["'「『]|["'」』]$/g, '')
    .replace(/^(角色外观|外观|描述)[:：]\s*/, '')
    .trim()
  return [...cleaned].slice(0, maxChars).join('')
}

/**
 * 调视觉模型描述一张图。永不抛错；返回 { ok:true, text } 或 { ok:false, error }。
 * fetchImpl 可注入（测试用的小桩）。
 */
export async function describeIdentityAppearance({
  base64, mediaType = 'image/jpeg', fetchImpl = fetch,
  url = IDENTITY_VISION_URL, model = IDENTITY_VISION_MODEL,
  key = '', timeoutMs = 60000, maxChars = IDENTITY_VISION_MAX_CHARS,
} = {}) {
  if (!base64 || typeof base64 !== 'string') return { ok: false, error: 'image_missing' }
  if (String(process.env.LIFE_VISION_ENABLED ?? '') === '0') return { ok: false, error: 'vision_disabled' }
  const apiKey = key || process.env.LIFE_VISION_KEY || readVisionKey()
  if (!apiKey) return { ok: false, error: 'vision_key_missing' }
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: IDENTITY_VISION_PROMPT },
            { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}` } },
          ],
        }],
        max_tokens: 2000,
      }),
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs) : undefined,
    })
    if (!res || !res.ok) return { ok: false, error: 'vision_http_' + (res ? res.status : '?') }
    const data = await res.json()
    const message = data && data.choices && data.choices[0] ? data.choices[0].message : null
    const text = normalizeAppearanceText(message ? message.content : '', maxChars)
    if (!text) return { ok: false, error: 'vision_empty' }
    return { ok: true, text }
  } catch {
    return { ok: false, error: 'vision_failed' }
  }
}
