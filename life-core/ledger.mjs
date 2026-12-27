import { DatabaseSync } from 'node:sqlite'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

function writeHighWater(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, String(value))
  chmodSync(tmp, 0o600)
  const fd = openSync(tmp, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, path)
  try {
    const dir = openSync(dirname(path), 'r')
    try { fsyncSync(dir) } finally { closeSync(dir) }
  } catch {}
}

export class Ledger {
  constructor(dbPath, hwmPath) {
    this.dbPath = dbPath
    this.hwmPath = hwmPath
    const dbExisted = existsSync(dbPath)
    if (dbExisted && !existsSync(hwmPath)) throw new Error('HWM_MISSING')
    this.db = new DatabaseSync(dbPath)
    this.db.exec('CREATE TABLE IF NOT EXISTS ledger (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
    if (!existsSync(hwmPath)) writeFileSync(hwmPath, '0')
    chmodSync(dbPath, 0o600)
    chmodSync(hwmPath, 0o600)
    const parsed = Number(readFileSync(hwmPath, 'utf8').trim())
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('HWM_INVALID')
    this.hwm = parsed
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ledger').get()
    if (row.m !== this.hwm) throw new Error(`HWM_MISMATCH:db=${row.m},hwm=${this.hwm}`)
  }

  append(body) {
    const next = this.hwm + 1
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO ledger(seq, body) VALUES (?, ?)').run(next, body)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    writeHighWater(this.hwmPath, next)
    this.hwm = next
    return next
  }

  importSnapshot(snapshot) {
    if (!Number.isSafeInteger(snapshot?.hwm) || snapshot.hwm <= this.hwm) {
      throw new Error(`ROLLBACK_REJECTED:${snapshot?.hwm}<=${this.hwm}`)
    }
    if (!Array.isArray(snapshot.rows) || snapshot.rows.length !== snapshot.hwm) {
      throw new Error('SNAPSHOT_INCOMPLETE')
    }
    for (const row of snapshot.rows) {
      if (!Number.isInteger(row?.seq) || row.seq < 1 || row.seq > snapshot.hwm || typeof row.body !== 'string') {
        throw new Error('SNAPSHOT_INVALID_ROW')
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec('DELETE FROM ledger')
      for (const row of snapshot.rows) this.db.prepare('INSERT INTO ledger(seq, body) VALUES (?, ?)').run(row.seq, row.body)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    writeHighWater(this.hwmPath, snapshot.hwm)
    this.hwm = snapshot.hwm
  }

  close() { this.db.close() }
}
