import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pruneBackups } from './maintenance.mjs'

const DAY = 24 * 3600 * 1000

function touch(path, mtime) {
  utimesSync(path, new Date(mtime), new Date(mtime))
}

function makeDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('pruneBackups 默认只删旧的策略产物 .life + manifest，不删明文 .db/.enc/.sha256', (t) => {
  const dir = makeDir(t, 'life-prune-default-')
  const now = Date.parse('2026-12-24T12:00:00Z')
  const old = now - 30 * DAY
  const fresh = now - DAY

  const oldPkg = join(dir, 'life-package-old.life')
  const oldPkgManifest = `${oldPkg}.manifest.json`
  const oldPlain = join(dir, 'life-legacy.db')
  const oldPlainSha = `${oldPlain}.sha256`
  const oldEnc = join(dir, 'life-legacy.db.enc')
  const freshPkg = join(dir, 'life-package-fresh.life')
  const freshManifest = `${freshPkg}.manifest.json`
  for (const path of [oldPkg, oldPkgManifest, oldPlain, oldPlainSha, oldEnc]) {
    writeFileSync(path, 'x')
    touch(path, old)
  }
  for (const path of [freshPkg, freshManifest]) {
    writeFileSync(path, 'x')
    touch(path, fresh)
  }

  const removed = pruneBackups(dir, { retentionDays: 14, now })
  assert.deepEqual(removed.sort(), [oldPkg, oldPkgManifest].sort())
  assert.equal(existsSync(oldPkg), false)
  assert.equal(existsSync(oldPkgManifest), false)
  assert.equal(existsSync(oldPlain), true, '明文 .db 不得被默认删除（可能是唯一可直接读取的旧备份）')
  assert.equal(existsSync(oldPlainSha), true)
  assert.equal(existsSync(oldEnc), true)
  assert.equal(existsSync(freshPkg), true)
  assert.equal(existsSync(freshManifest), true)

  // 再跑一次是幂等的，且仍不碰明文。
  const again = pruneBackups(dir, { retentionDays: 14, now })
  assert.deepEqual(again, [])
  assert.equal(existsSync(oldPlain), true)
})

test('pruneBackups 删除孤儿 .life.manifest.json（对应 .life 已不存在且过期）', (t) => {
  const dir = makeDir(t, 'life-prune-orphan-')
  const now = Date.parse('2026-12-24T12:00:00Z')
  const old = now - 30 * DAY
  const orphan = join(dir, 'life-package-gone.life.manifest.json')
  const kept = join(dir, 'life-package-kept.life.manifest.json')
  writeFileSync(orphan, 'x'); touch(orphan, old)
  writeFileSync(kept, 'x'); touch(kept, old)
  writeFileSync(keepPkg(kept), 'x'); touch(keepPkg(kept), now - DAY) // 包还在但新鲜 → manifest 保留

  const removed = pruneBackups(dir, { retentionDays: 14, now })
  assert.deepEqual(removed, [orphan])
  assert.equal(existsSync(orphan), false)
  assert.equal(existsSync(kept), true)
})

function keepPkg(manifestPath) {
  return manifestPath.slice(0, -'.manifest.json'.length)
}

test('pruneBackups 显式 includePlaintext 才按旧行为删 .db 与其 .sha256', (t) => {
  const dir = makeDir(t, 'life-prune-plaintext-')
  const now = Date.parse('2026-12-24T12:00:00Z')
  const old = now - 30 * DAY
  const oldDb = join(dir, 'old.db')
  const oldSha = `${oldDb}.sha256`
  const freshDb = join(dir, 'fresh.db')
  writeFileSync(oldDb, 'x'); touch(oldDb, old)
  writeFileSync(oldSha, 'x'); touch(oldSha, old)
  writeFileSync(freshDb, 'x'); touch(freshDb, now - DAY)

  // 先用默认选项：明文一个都不删。
  assert.deepEqual(pruneBackups(dir, { retentionDays: 14, now }), [])
  assert.equal(existsSync(oldDb), true)

  const removed = pruneBackups(dir, { retentionDays: 14, now, includePlaintext: true })
  assert.deepEqual(removed, [oldDb])
  assert.equal(existsSync(oldDb), false)
  assert.equal(existsSync(oldSha), false)
  assert.equal(existsSync(freshDb), true)
})

test('pruneBackups 对不存在的目录返回空数组', () => {
  assert.deepEqual(pruneBackups('/tmp/life-prune-does-not-exist-xyz', { retentionDays: 14 }), [])
})
