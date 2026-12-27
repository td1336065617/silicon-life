import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { decryptBackup, encryptBackup, generateBackupKey, rotateBackupKey } from './encryption.mjs'

test('AES-256-GCM backup roundtrip and key rotation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'life-enc-'))
  const src = join(dir, 'backup.db')
  const enc = join(dir, 'backup.enc')
  const dec = join(dir, 'restored.db')
  const rotated = join(dir, 'backup.rot.enc')
  const oldKey = generateBackupKey()
  const newKey = generateBackupKey()
  writeFileSync(src, 'ledger backup bytes')
  encryptBackup(src, enc, oldKey)
  assert.notDeepEqual(readFileSync(enc), readFileSync(src))
  assert.equal(statSync(enc).mode & 0o777, 0o600)
  assert.throws(() => decryptBackup(enc, dec, newKey))
  decryptBackup(enc, dec, oldKey)
  assert.equal(readFileSync(dec, 'utf8'), 'ledger backup bytes')
  rotateBackupKey(enc, rotated, oldKey, newKey)
  assert.equal(readFileSync(dec, 'utf8'), 'ledger backup bytes')
  rmSync(dir, { recursive: true, force: true })
})
