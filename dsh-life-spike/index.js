import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { QuarantineStore } from './h11-quarantine.mjs'
import { ExitController } from './h15-controls.mjs'
import { signHash } from './h08-signature.mjs'

export const name = 'dsh-life-spike'
export const inject = ['systemPrompt', 'timer', 'commands']

export function apply(ctx, config = {}) {
  const logPath = config.logPath ?? '/tmp/dsh-life-spike/events.ndjson'
  const killFile = '/tmp/dsh-life-spike/KILL'
  const backupKeyPath = '/tmp/dsh-life-spike/h08-backup.key'
  const modes = new Map()
  const exitController = new ExitController()
  const quarantine = new QuarantineStore()
  const log = (kind, data = {}) => {
    try {
      mkdirSync(dirname(logPath), { recursive: true })
      appendFileSync(logPath, JSON.stringify({ ts: Date.now(), kind, ...data }) + '\n')
    } catch {}
  }

  log('plugin/apply', { version: '0.1.0' })

  if (process.env.DSH_LIFE_SPIKE_DISABLED === '1' || existsSync(killFile)) {
    log('plugin/disabled', { reason: 'kill-switch' })
    return
  }

  ctx.commands.register({
    definitionId: 'life-spike:life-mode',
    name: 'life-mode',
    description: 'Phase 1 diagnostic: set the session mode (off; no_record is a life-local preset)',
    input: { hint: '<off|no args>' },
    recordInput: false,
    handler: (invocation) => {
      const sid = invocation.agent.session.id
      const value = invocation.rawInput.trim()
      if (value === '') {
        return { kind: 'success', text: `当前会话模式：${modes.get(sid) ?? 'off'}（仅 /life-admit 入口受保护）` }
      }
      if (value === 'no_record') {
        return { kind: 'error', text: 'no_record 走 life-local preset（memory-only）；请新建 life-local 会话。' }
      }
      if (value !== 'off') {
        return { kind: 'error', text: '用法：/life-mode <off>，或空参数查询。' }
      }
      modes.set(sid, value)
      exitController.cancel(sid)
      log('h15/mode', { sessionId: sid, mode: value })
      return { kind: 'success', text: `当前会话模式：${value}（no_record 请使用 life-local preset）` }
    },
  })

  ctx.commands.register({
    definitionId: 'life-spike:life-admit',
    name: 'life-admit',
    description: 'Phase 1 diagnostic ingress: admit a clean message or quarantine it before DSH delivery (only this command path)',
    input: { hint: '<text>' },
    recordInput: false,
    handler: (invocation) => {
      const raw = invocation.rawInput
      const sid = invocation.agent.session.id
      const mode = modes.get(sid) ?? 'off'
      const unit = { text: raw }
      const decision = quarantine.admit({
        purpose: 'life-spike-test',
        units: [unit],
        messageId: randomUUID(),
      })
      if (!decision.admitted) {
        log('h11/admit-blocked', { sessionId: sid, mode, reason: decision.reason })
        return { kind: 'success', text: '输入已隔离，未进入模型会话。' }
      }
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: raw }],
        source: { kind: 'user' },
      }
      invocation.agent.followup(message)
      log('h11/admit-ok', { sessionId: sid, mode })
      return { kind: 'success', text: '输入已放行并注入当前会话。' }
    },
  })

  ctx.commands.register({
    definitionId: 'life-spike:life-spike-exit',
    name: 'life-spike-exit',
    description: 'Phase 1 diagnostic: two-step exit confirmation',
    input: { hint: '[confirm]' },
    recordInput: false,
    handler: (invocation) => {
      const sid = invocation.agent.session.id
      const result = exitController.request(sid, invocation.rawInput, modes.get(sid) ?? 'off')
      if (result.kind === 'first') log('h15/exit-first-step', { sessionId: sid })
      if (result.kind === 'confirm') {
        modes.set(sid, 'off')
        log('h15/exit-confirmed', { sessionId: sid })
      }
      return { kind: result.kind === 'error' ? 'error' : 'success', text: result.text }
    },
  })

  const im = ctx.get('im')
  log('h06/im-probe', { present: Boolean(im) })
  if (im) {
    try {
      const status = im.status()
      log('h06/im-status', {
        bots: status.bots?.length ?? null,
        sources: status.sources?.length ?? null,
        pendingDeliveries: status.pendingDeliveries ?? null,
      })
    } catch (error) {
      log('h06/im-error', { message: String(error).slice(0, 300) })
    }
  }

  try {
    const db = new DatabaseSync('/tmp/dsh-life-spike/h07.db')
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS probe_fts USING fts5(text)')
    db.exec("DELETE FROM probe_fts")
    db.prepare('INSERT INTO probe_fts(text) VALUES (?)').run('alpha synthetic memory')
    const hit = db.prepare("SELECT count(*) AS c FROM probe_fts WHERE probe_fts MATCH 'alpha'").get()
    const integrity = db.prepare('PRAGMA integrity_check').get()
    const backupPath = '/tmp/dsh-life-spike/h08-backup.db'
    if (existsSync(backupPath)) unlinkSync(backupPath)
    db.exec(`VACUUM INTO '${backupPath}'`)
    chmodSync(backupPath, 0o600)
    const backupBytes = statSync(backupPath).size
    const backupHash = createHash('sha256').update(readFileSync(backupPath)).digest('hex')
    const manifestPath = `${backupPath}.sha256`
    let backupKey
    if (existsSync(backupKeyPath)) backupKey = readFileSync(backupKeyPath)
    else {
      backupKey = randomBytes(32)
      writeFileSync(backupKeyPath, backupKey)
      chmodSync(backupKeyPath, 0o600)
    }
    const backupSignature = signHash(backupHash, backupKey)
    writeFileSync(manifestPath, `${backupHash}  h08-backup.db\nhmac-sha256:${backupSignature}\n`)
    chmodSync(manifestPath, 0o600)
    db.close()
    log('h07/sqlite-fts5', { hit, integrity })
    log('h08/sqlite-backup', { backupPath, backupBytes })
    log('h08/backup-manifest', { manifestPath, backupHash })
    log('h08/backup-signature', { manifestPath, signaturePrefix: backupSignature.slice(0, 16) })
  } catch (error) {
    log('h07/sqlite-error', { message: String(error).slice(0, 500) })
  }

  try {
    ctx.timer.timeout(() => {
      log('h05/timer-fired', { at: Date.now() })
    }, 1500)
  } catch (error) {
    log('h05/timer-error', { message: String(error).slice(0, 500) })
  }

  ctx.systemPrompt.section({
    name: 'life-spike:dynamic-context',
    order: 900,
    text: (context) => `[LIFE-SPIKE] probe=dynamic session=${context.session?.id ?? 'unknown'}`,
    retirement: 'life-spike retired',
  })

  ctx.systemPrompt.section({
    name: 'life-spike:synthetic-recall',
    order: 901,
    text: () => '[LIFE-SPIKE-RECALL] synthetic_fact=ORCHID-7 source=synthetic no_tool_required',
    retirement: 'life-spike synthetic recall retired',
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const mode = modes.get(payload.agent?.session?.id) ?? 'off'
    log('agent/pre-step', {
      sessionId: payload.agent?.session?.id,
      turn: payload.turn,
      step: payload.step,
    })
    return next()
  })

  ctx.on('session/event', (session, event) => {
    if (!['turn/start', 'turn/end', 'user/message', 'assistant/message', 'tool/result', 'step/start', 'step/end'].includes(event.type)) return
    log('session/event', {
      sessionId: session.id,
      type: event.type,
      seq: event.seq,
      turn: event.data?.turn,
      step: event.data?.step,
    })
  })

}
