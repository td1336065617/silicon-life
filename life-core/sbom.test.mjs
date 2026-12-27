import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// SBOM 回归：把《硅基生命-依赖清单与许可.md》钉成可检查的产物。
// 只读文件，不联网、不装包；node_modules 不存在时跳过与安装树的逐包比对。

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const docPath = join(repoRoot, '硅基生命-依赖清单与许可.md')
const bundleDir = join(repoRoot, 'dsh-life-bundle')

function workspacePackageNames() {
  const names = []
  for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgPath = join(repoRoot, entry.name, 'package.json')
    if (!existsSync(pkgPath)) continue
    names.push(JSON.parse(readFileSync(pkgPath, 'utf8')).name)
  }
  return names
}

function installedPackageNames(nodeModulesDir) {
  const names = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.')) continue
      const full = join(dir, name)
      if (name.startsWith('@')) { walk(full); continue }
      const pkgPath = join(full, 'package.json')
      if (existsSync(pkgPath)) names.push(JSON.parse(readFileSync(pkgPath, 'utf8')).name)
    }
  }
  walk(nodeModulesDir)
  return names
}

test('SBOM 文档存在，并列出仓库内每个 package.json 的包名', () => {
  assert.ok(existsSync(docPath), `缺少 SBOM 文档：${docPath}`)
  const doc = readFileSync(docPath, 'utf8')
  const names = workspacePackageNames()
  assert.ok(names.includes('@local/life-core'))
  assert.ok(names.includes('@local/dsh-life-bundle'))
  assert.ok(names.includes('@local/dsh-life-spike'))
  for (const name of names) {
    assert.ok(doc.includes(name), `SBOM 文档未列出 package.json 的包名：${name}`)
  }
})

test('三个产品包的依赖声明与文档一致：life-core/spike 无第三方依赖，bundle 两个直接依赖', () => {
  const doc = readFileSync(docPath, 'utf8')
  for (const dir of ['life-core', 'dsh-life-spike']) {
    const pkg = JSON.parse(readFileSync(join(repoRoot, dir, 'package.json'), 'utf8'))
    assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, `${dir} 不应有第三方依赖`)
    assert.ok(doc.includes(pkg.name), `文档缺少 ${pkg.name}`)
  }
  const bundle = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8'))
  assert.deepEqual(bundle.dependencies, {
    '@deepseek-ai/dsh-session-persistence': '0.3.0-rc.4',
    '@deepseek-ai/dsh-session-persistence-jsonl': '0.3.0-rc.4',
  })
  for (const [name, version] of Object.entries(bundle.dependencies)) {
    assert.ok(doc.includes(name), `文档缺少直接依赖 ${name}`)
    assert.ok(doc.includes(version), `文档缺少直接依赖版本 ${version}`)
  }
  // 宿主版本与 engines 约束必须写在文档里，升级宿主时能对着看。
  assert.ok(doc.includes('0.3.0-rc.4'))
  assert.ok(doc.includes('engines'))
})

test('有锁文件时文档说明 npm ci / 锁文件，且安装树里的每个包都在清单中', (t) => {
  const doc = readFileSync(docPath, 'utf8')
  const lockPath = join(bundleDir, 'package-lock.json')
  assert.ok(existsSync(lockPath), 'dsh-life-bundle 应有 package-lock.json')
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  assert.equal(lock.lockfileVersion, 3)
  assert.deepEqual(lock.packages[''].dependencies, JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8')).dependencies)
  assert.match(doc, /npm ci/)
  assert.match(doc, /npm audit/)

  const nodeModules = join(bundleDir, 'node_modules')
  if (!existsSync(nodeModules)) {
    t.skip('dsh-life-bundle/node_modules 未安装，跳过安装树逐包比对')
    return
  }
  const installed = installedPackageNames(nodeModules)
  assert.ok(installed.length > 0)
  const missing = installed.filter((name) => !doc.includes(name))
  assert.deepEqual(missing, [], `SBOM 文档漏列已安装的传递依赖：${missing.join(', ')}`)

  // 许可字段来自实装 package.json；文档必须如实写出（至少覆盖已安装包出现的许可名）。
  for (const license of ['MIT', 'BSD-3-Clause', 'ISC', 'Apache-2.0', '0BSD']) {
    assert.ok(doc.includes(license), `文档缺少许可：${license}`)
  }
})
