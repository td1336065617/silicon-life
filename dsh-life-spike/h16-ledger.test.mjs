import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger } from './h16-ledger.mjs'

test('ledger persists high-water and records across reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'h16-'))
  const db = join(dir, 'ledger.db')
  const hwm = join(dir, 'ledger_high_water')
  const a = new Ledger(db, hwm)
  assert.equal(a.append('one'), 1)
  assert.equal(a.append('two'), 2)
  a.close()
  const b = new Ledger(db, hwm)
  assert.equal(b.hwm, 2)
  b.close()
  assert.equal(readFileSync(hwm, 'utf8'), '2')
})

test('old snapshot with lower high-water is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'h16-'))
  const a = new Ledger(join(dir, 'ledger.db'), join(dir, 'ledger_high_water'))
  a.append('one')
  a.append('two')
  assert.throws(() => a.importSnapshot({ hwm: 1, rows: [] }), /ROLLBACK_REJECTED/)
  a.close()
})

test('ledger and high-water are owner-only files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'h16-'))
  const db = join(dir, 'ledger.db')
  const hwm = join(dir, 'ledger_high_water')
  const a = new Ledger(db, hwm)
  a.append('one')
  a.close()
  assert.equal(statSync(db).mode & 0o777, 0o600)
  assert.equal(statSync(hwm).mode & 0o777, 0o600)
})

test('existing ledger with missing high-water fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'h16-'))
  const db = join(dir, 'ledger.db')
  const hwm = join(dir, 'ledger_high_water')
  const a = new Ledger(db, hwm)
  a.append('one')
  a.close()
  unlinkSync(hwm)
  assert.throws(() => new Ledger(db, hwm), /HWM_MISSING/)
})

test('database/high-water mismatch fails closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'h16-'))
  const db = join(dir, 'ledger.db')
  const hwm = join(dir, 'ledger_high_water')
  const a = new Ledger(db, hwm)
  a.append('one')
  a.append('two')
  a.close()
  writeFileSync(hwm, '1')
  assert.throws(() => new Ledger(db, hwm), /HWM_MISMATCH/)
})
