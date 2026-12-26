#!/usr/bin/env node
/**
 * 收集 Electron 壳在 asar 外运行所需的最小依赖闭包（默认只有 `electron-updater`）。
 *
 * 背景：壳编译产物 `shell/dist/*.js` 只 require node 内建模块、`electron` 与 `electron-updater`；
 * 后端走 `resources/server/node_modules`（由 collect-server-deps.mjs 收集）。但 electron-builder
 * 默认会把根 `package.json` 的全部生产 dependencies（数百个包、含 AWS SDK / sharp / koffi 等）
 * 打进 `app.asar` 并逐个串行算 SHA256，既臃肿又极慢。
 *
 * 因此 `build.files` 用 `"!node_modules/**"` 排除自动依赖打包，改由本脚本把壳依赖闭包按物理
 * 相对路径复制到 `node_modules/.cache/wexora-shell-deps`，再经 `extraResources` 放到
 * `resources/node_modules` —— 它在 `app.asar` 的 Node 目录向上解析链上，require 可直接命中。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NM = path.join(ROOT, 'node_modules')
const DEST = path.join(NM, '.cache', 'wexora-shell-deps')
const ROOTS = ['electron-updater']

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function resolvePackageDir(name, fromDir) {
  let dir = fromDir
  while (dir.startsWith(ROOT)) {
    const candidate = path.join(dir, 'node_modules', name)
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const rootCandidate = path.join(NM, name)
  return fs.existsSync(path.join(rootCandidate, 'package.json')) ? rootCandidate : undefined
}

const entries = new Map()
const queue = ROOTS.map((name) => ({ name, fromDir: ROOT }))
const missing = []
while (queue.length > 0) {
  const { name, fromDir } = queue.shift()
  const srcDir = resolvePackageDir(name, fromDir)
  if (srcDir === undefined) {
    missing.push(name)
    continue
  }
  const relPath = path.relative(NM, srcDir).split(path.sep).join('/')
  if (relPath.startsWith('..') || entries.has(relPath)) continue
  const pkg = readJson(path.join(srcDir, 'package.json'))
  if (!pkg) continue
  entries.set(relPath, { name: pkg.name, version: pkg.version, srcDir, pkg })
  for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, fromDir: srcDir })
}

if (missing.length > 0) {
  console.error('[collect-shell-deps] 找不到依赖包：' + missing.join(', '))
  process.exit(1)
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) copyDir(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

fs.rmSync(DEST, { recursive: true, force: true })
for (const item of entries.values()) {
  const rel = path.relative(NM, item.srcDir)
  copyDir(item.srcDir, path.join(DEST, rel))
}

// 自检：从收集目录能解析 electron-updater，且每个包声明的 dependencies 在目标布局下全部可解析。
const requireFromDest = createRequire(path.join(DEST, 'index.js'))
requireFromDest.resolve('electron-updater')
const problems = []
for (const item of entries.values()) {
  const rel = path.relative(NM, item.srcDir)
  const req = createRequire(path.join(DEST, rel, 'package.json'))
  for (const dep of Object.keys(item.pkg.dependencies ?? {})) {
    try {
      const resolved = req.resolve(dep + '/package.json')
      const ver = readJson(resolved)?.version
      if (ver !== item.pkg.dependencies[dep] && !semverSatisfies(ver, item.pkg.dependencies[dep])) {
        problems.push(`${item.name} → ${dep} 解析到版本 ${ver}，声明范围 ${item.pkg.dependencies[dep]}`)
      }
    } catch {
      try {
        req.resolve(dep)
      } catch {
        problems.push(`${item.name} → ${dep} 无法解析`)
      }
    }
  }
}
function semverSatisfies(version, range) {
  try {
    // 离线粗校验：精确 / ^ / ~ 主版本一致即可（严格校验已在 collect-server-deps 用 semver 做过）。
    if (version === range) return true
    const clean = (s) => s.replace(/^[~^>=<\s]+/, '').split('-')[0].split('.')
    const a = clean(version).map(Number)
    const b = clean(range).map(Number)
    if (a[0] !== b[0]) return false
    return b[0] > 0 || a[1] === b[1]
  } catch {
    return true
  }
}
if (problems.length > 0) {
  console.error('[collect-shell-deps] 自检失败：\n' + problems.map((p) => '  - ' + p).join('\n'))
  process.exit(1)
}
fs.writeFileSync(
  path.join(DEST, '.wexora-shell-deps.json'),
  JSON.stringify({ packages: entries.size, files: [...entries.keys()] }, null, 2),
)
console.log(`[collect-shell-deps] 壳依赖闭包收集并自检通过：${entries.size} 个包 → ${path.relative(ROOT, DEST)}`)
