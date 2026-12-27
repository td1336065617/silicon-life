import { createHmac, timingSafeEqual } from 'node:crypto'

export function signHash(hash, key) {
  return createHmac('sha256', key).update(hash).digest('hex')
}

export function verifySignature(hash, signature, key) {
  const expected = Buffer.from(signHash(hash, key), 'hex')
  const actual = Buffer.from(signature, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
