import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Ledger } from './ledger.mjs'
import { signHash, verifySignature } from './signature.mjs'

test('ledger append survives reopen with high-water and 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-core-'))
  const db = join(dir, 'life.db')
  const hwm = join(dir, 'ledger.hwm')
  const ledger = new Ledger(db, hwm)
  assert.equal(ledger.append('{"a":1}'), 1)
  ledger.close()
  const again = new Ledger(db, hwm)
  assert.equal(again.hwm, 1)
  assert.equal(statSync(db).mode & 0o777, 0o600)
  assert.equal(statSync(hwm).mode & 0o777, 0o600)
  again.close()
  rmSync(dir, { recursive: true, force: true })
})

test('signature verifies original and rejects tamper', () => {
  const key = Buffer.from('test-key')
  const hash = 'a'.repeat(64)
  assert.equal(verifySignature(hash, signHash(hash, key), key), true)
  assert.equal(verifySignature('b'.repeat(64), signHash(hash, key), key), false)
  assert.equal(readFileSync(new URL('./signature.mjs', import.meta.url), 'utf8').length > 0, true)
})

test('backup copies with 0600 and returns sha256', async () => {
  const { mkdtempSync, writeFileSync, statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { backupFile } = await import('./backup.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'life-backup-'))
  const src = join(dir, 'life.db')
  const dst = join(dir, 'backup.db')
  writeFileSync(src, 'ledger-data')
  const { hash } = backupFile(src, dst)
  assert.equal(statSync(dst).mode & 0o777, 0o600)
  assert.equal(hash.length, 64)
  rmSync(dir, { recursive: true, force: true })
})
