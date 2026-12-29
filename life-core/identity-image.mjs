/**
 * v2.26.0 按需视觉注入（capture pre-step 用）：
 * 只有用户这轮问到「长相 / 样子 / 形象 / 照片 / 头像 / 外貌」这类话时，
 * 才把身份契约里的形象图读出来（拿到算力后由 capture.js 交给 DSH 的 attachments
 * store 换成 ImageBlock，附在 <life-identity> 那条 extra 消息里）。
 * 每轮不注入；读不到图 / 没有 attachments store → 返回 null，调用方静默降级
 * （文字摘要照常注入，不报错）。
 *
 * 纯函数 + 本地读文件，不联网、不写盘；所有名字都过 isSafeIdentityImageName，
 * 不接受路径（只接受文件名）。
 */
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const IDENTITY_IMAGE_MAX_BYTES = 5 * 1024 * 1024

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/

export function isSafeIdentityImageName(name) {
  return typeof name === 'string' && SAFE_NAME.test(name) && !name.includes('..')
}

// 「你长什么样」这种问自己的长相/形象的话。
// 「这样子」「那样子」不算（负向后顾排除 这/那 开头的「样子」）。
const CUE_PATTERNS = [
  /(?:你|您|它|自己|大肥鱼)[^。！？\n]{0,6}(?:长什么样|长啥样|什么样子|啥样子|长相|外貌|(?<![这那])样子|形象照|形象图|头像|照片)/,
  /(?:看看|给我看|发我|来一张|来张)[^。！？\n]{0,8}(?:照片|头像|形象图|样子)/,
  /你(?:生得|长得)[^。！？\n]{0,4}(?:什么|啥)样/,
  /what do you look like|your (?:avatar|portrait|photo|appearance)/i,
]

/** 这轮用户的话是不是在问它的长相/形象（只有这种轮才带图）。 */
export function isIdentityImageCue(text) {
  const t = String(text ?? '').trim()
  if (!t || t.length > 300) return false
  return CUE_PATTERNS.some((re) => re.test(t))
}

/** 读形象图：{ data: Buffer, mediaType, name } 或 null（不抛错）。 */
export function loadIdentityImage({ root, name } = {}) {
  if (!root || !isSafeIdentityImageName(name)) return null
  try {
    const file = join(root, name)
    if (!existsSync(file)) return null
    const size = statSync(file).size
    if (size <= 0 || size > IDENTITY_IMAGE_MAX_BYTES) return null
    const data = readFileSync(file)
    const mediaType = /\.png$/i.test(name) ? 'image/png'
      : (/\.webp$/i.test(name) ? 'image/webp' : 'image/jpeg')
    return { data, mediaType, name }
  } catch {
    return null
  }
}
