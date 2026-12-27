import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'

const MAGIC = Buffer.from('LIFEENC1')
const IV_LEN = 12
const TAG_LEN = 16

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('backup key must be 32 bytes')
}

function encryptBuffer(data, key) {
  assertKey(key)
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(MAGIC)
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext])
}

function decryptBuffer(payload, key) {
  assertKey(key)
  if (!Buffer.isBuffer(payload) || payload.length < MAGIC.length + IV_LEN + TAG_LEN || !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('invalid encrypted backup')
  }
  const iv = payload.subarray(MAGIC.length, MAGIC.length + IV_LEN)
  const tag = payload.subarray(MAGIC.length + IV_LEN, MAGIC.length + IV_LEN + TAG_LEN)
  const ciphertext = payload.subarray(MAGIC.length + IV_LEN + TAG_LEN)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(MAGIC)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export function generateBackupKey() { return randomBytes(32) }

export function encryptBackup(source, destination, key) {
  const payload = encryptBuffer(readFileSync(source), key)
  writeFileSync(destination, payload)
  chmodSync(destination, 0o600)
  return { destination, bytes: payload.length }
}

export function decryptBackup(source, destination, key) {
  const payload = decryptBuffer(readFileSync(source), key)
  writeFileSync(destination, payload)
  chmodSync(destination, 0o600)
  return { destination, bytes: payload.length }
}

export function rotateBackupKey(source, destination, oldKey, newKey) {
  const data = decryptBuffer(readFileSync(source), oldKey)
  const payload = encryptBuffer(data, newKey)
  writeFileSync(destination, payload)
  chmodSync(destination, 0o600)
  return { destination, bytes: payload.length }
}
