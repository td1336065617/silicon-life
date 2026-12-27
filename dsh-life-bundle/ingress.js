import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { QuarantineStore } from './quarantine.mjs'

export const name = 'life-ingress'
export const inject = ['commands']

export function apply(ctx, config = {}) {
  const quarantine = new QuarantineStore()
  const log = (kind, data = {}) => {
    if (!config.logPath) return
    try {
      mkdirSync(dirname(config.logPath), { recursive: true })
      appendFileSync(config.logPath, JSON.stringify({ ts: Date.now(), kind, ...data }) + '\n')
    } catch {}
  }
  ctx.commands.register({
    definitionId: 'life-bundle:life-admit',
    name: 'life-admit',
    description: 'life bundle ingress: quarantine sensitive input before DSH delivery',
    input: { hint: '<text>' },
    recordInput: false,
    handler: (invocation) => {
      const raw = invocation.rawInput
      const decision = quarantine.admit({
        purpose: 'life-spike-test',
        units: [{ text: raw }],
        messageId: randomUUID(),
      })
      if (!decision.admitted) {
        log('life-bundle/admit-blocked', { sessionId: invocation.agent.session.id, reason: decision.reason })
        return { kind: 'success', text: '输入已隔离，未进入模型会话。' }
      }
      invocation.agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: raw }],
        source: { kind: 'user' },
      })
      log('life-bundle/admit-ok', { sessionId: invocation.agent.session.id })
      return { kind: 'success', text: '输入已放行并注入当前会话。' }
    },
  })
}
