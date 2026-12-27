import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { deleteDshSession } from './session-delete.mjs'

test('H13 local JSONL session delete with root guard and receipt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'h13-sessions-'))
  const p = new JsonlSessionPersistence(new Context(), { root, compression: 'none' })
  const id = 'h13-delete-test'
  const header = { id, version: 4, createdAt: Date.now(), cwd: '/tmp', isSeeded: false, agentPreset: 'standard' }
  const h = await p.create(header)
  await h.flush()
  const before = await p.stat(id)
  assert.equal(before.location.kind, 'jsonl')
  const blocked = await deleteDshSession({ persistence: p, id, root, isActive: () => true })
  assert.equal(blocked.reason, 'ACTIVE_SESSION')
  const result = await deleteDshSession({ persistence: p, id, root, telemetry: { sharing: 'feedback-only' } })
  assert.equal(result.deleted, true)
  assert.equal(result.telemetry, 'not_controlled')
  assert.equal(result.telemetrySharing, 'feedback-only')
  assert.equal(await p.stat(id), undefined)
  rmSync(root, { recursive: true, force: true })
})
