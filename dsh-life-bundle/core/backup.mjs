import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, readFileSync } from 'node:fs'

export function backupFile(source, destination) {
  copyFileSync(source, destination)
  chmodSync(destination, 0o600)
  const hash = createHash('sha256').update(readFileSync(destination)).digest('hex')
  return { destination, hash }
}
