export class ExitController {
  constructor({ ttlMs = 60_000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs
    this.now = now
    this.pending = new Map()
  }

  request(sessionId, rawInput, mode) {
    const input = String(rawInput ?? '').trim()
    if (!this.pending.has(sessionId)) {
      if (input !== '') return { kind: 'error', text: '第一步不接受参数；请先输入 /life-spike-exit。' }
      if (mode === 'off') return { kind: 'success', text: '当前已是普通模式，无需退出。' }
      this.pending.set(sessionId, this.now() + this.ttlMs)
      return { kind: 'first', text: '第一步已记录；60 秒内再次输入 /life-spike-exit 确认退出。' }
    }
    const expiresAt = this.pending.get(sessionId)
    this.pending.delete(sessionId)
    if (this.now() > expiresAt) return { kind: 'error', text: '确认已过期，请重新输入 /life-spike-exit。' }
    if (input !== '' && input !== 'confirm') return { kind: 'error', text: '已取消退出。' }
    return { kind: 'confirm', text: '已退出并恢复 off；没有删除任何记忆。' }
  }

  cancel(sessionId) { this.pending.delete(sessionId) }
}
