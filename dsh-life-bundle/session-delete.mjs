import { existsSync, rmSync } from 'node:fs'
import { dirname, sep } from 'node:path'

export async function deleteDshSession({ persistence, id, root, isActive = () => false, telemetry = undefined }) {
  if (isActive(id)) return { id, deleted: false, reason: 'ACTIVE_SESSION' }
  const snapshot = await persistence.stat(id)
  if (!snapshot) return { id, deleted: false, reason: 'NOT_FOUND' }
  const path = snapshot.location?.path
  if (!path) return { id, deleted: false, reason: 'NO_LOCAL_LOCATION' }
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  if (!path.startsWith(prefix)) return { id, deleted: false, reason: 'OUTSIDE_ROOT' }
  rmSync(dirname(path), { recursive: true, force: true })
  const after = await persistence.stat(id)
  if (after !== undefined) throw new Error(`session still visible after delete: ${id}`)
  return {
    id, deleted: true, path,
    telemetry: 'not_controlled',
    telemetrySharing: telemetry?.sharing ?? 'unknown',
    receiptId: `delete:${id}`,
  }
}
