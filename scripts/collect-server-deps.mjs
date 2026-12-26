/**
 * 收集后端（server/）运行时需要的 npm 包，复制到 server/node_modules（E-6）。
 *
 * 原理：从后端真实 import 的根包出发，对每个包按 Node 自己的解析顺序（从该包
 * 所在目录逐级向上找 node_modules/<dep>）解析依赖目录，并把解析结果相对根
 * node_modules 的物理相对路径原样复制到 server/node_modules。这样：
 *   - 版本冲突下沉的嵌套包（如 chokidar@5 而非根里的 4.x）有自己的精确条目，
 *     不会漏在清单外，也不会被静默覆盖成根版本；
 *   - 复制后用 createRequire 对每个包声明的 dependencies 做真实解析自检，
 *     解析失败或与 lockfile 版本不符直接 exit 1（打包期硬失败，不到用户机器上炸）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NM = path.join(ROOT, 'node_modules')
const DEST = path.join(ROOT, 'server', 'node_modules')

/** 后端运行时真正 import 的根包（cordis 兼作打包哨兵）。 */
const ROOTS = [
  '@deepseek-ai/cordis',
  'js-yaml',
  'node-pty',
  'semver',
]

const lockPackages = (() => {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'))
    return lock.packages ?? {}
  } catch {
    return {}
  }
})()

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 从 fromDir 出发按 Node 目录规则解析包根目录；找不到返回 undefined。 */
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

/**
 * 收集闭包：key 是相对根 node_modules 的物理路径（顶层就是包名；嵌套冲突包是
 * `<parent>/node_modules/<dep>`）。node_modules 本身不再由 copyDir 整棵复制，
 * 而是作为独立条目精确收集，杜绝「复制了但清单里没有」的盲区。
 */
function collect(roots) {
  const entries = new Map() // relPath -> { name, srcDir, version }
  const queue = roots.map((name) => ({ name, fromDir: ROOT }))
  const missing = []
  while (queue.length > 0) {
    const { name, fromDir } = queue.shift()
    const srcDir = resolvePackageDir(name, fromDir)
    if (srcDir === undefined) {
      missing.push(`${name} (from ${path.relative(ROOT, fromDir)})`)
      continue
    }
    const relPath = path.relative(NM, srcDir).split(path.sep).join('/')
    if (relPath.startsWith('..') || entries.has(relPath)) continue
    const pkg = readJson(path.join(srcDir, 'package.json'))
    if (pkg === undefined) continue
    entries.set(relPath, { name: pkg.name ?? name, srcDir, version: pkg.version })
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      queue.push({ name: dep, fromDir: srcDir })
    }
  }
  return { entries, missing }
}

const SKIP_DIRS = new Set([
  '.github', '.git', 'docs', 'test', 'tests', '__tests__', 'examples', 'benchmark', 'benchmarks', 'node_modules',
])
const SKIP_PATHS = new Set(['node-pty/build', 'node-pty/src', 'node-pty/typings'])
const SKIP_EXTS = ['.map', '.d.ts', '.ts', '.mts', '.cts', '.md', '.markdown']
const SKIP_PLATFORM_DIRS = new Set([
  'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'linux-ia32',
  'win32-arm64', 'win32-ia32', 'freebsd-x64', 'openbsd-x64', 'sunos-x64',
  'android-arm', 'android-arm64', 'android-ia32', 'android-x64',
])

function copyDir(from, to, rel = '') {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_PLATFORM_DIRS.has(entry.name) || SKIP_PATHS.has(childRel)) continue
      copyDir(src, dst, childRel)
    } else if (SKIP_EXTS.some((ext) => entry.name.endsWith(ext))) {
      continue
    } else if (entry.isSymbolicLink()) {
      try {
        fs.copyFileSync(src, dst)
      } catch {
        /* 断链忽略 */
      }
    } else {
      fs.copyFileSync(src, dst)
    }
  }
}

function dirSizeBytes(dir) {
  let total = 0
  if (!fs.existsSync(dir)) return 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) total += dirSizeBytes(p)
    else if (entry.isFile()) total += fs.statSync(p).size
  }
  return total
}

/** 清理 DEST 里不在本次收集清单里的陈旧包目录，避免历史残留抬高体积与遮蔽解析。 */
function pruneStale(destDir, keepRelPaths, currentRel = '') {
  if (!fs.existsSync(destDir)) return
  for (const entry of fs.readdirSync(destDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.bin') continue
    const rel = currentRel === '' ? entry.name : `${currentRel}/${entry.name}`
    const full = path.join(destDir, entry.name)
    if (entry.name.startsWith('@') && rel !== currentRel && !keepRelPaths.has(rel)) {
      // scoped 目录：递归看子包，若整个 scope 都没有存活包最后删空目录
      pruneStale(full, keepRelPaths, rel)
      if (fs.existsSync(full) && fs.readdirSync(full).length === 0) fs.rmSync(full, { recursive: true, force: true })
      continue
    }
    if (rel.split('/node_modules/').pop()?.includes('/') && rel.includes('/node_modules/')) {
      // 嵌套 scoped 包（<parent>/node_modules/@scope/<pkg>）的 @scope 层在上面分支处理
    }
    const keepExact = [...keepRelPaths].some((k) => k === rel || k.startsWith(rel + '/'))
    if (!keepExact) {
      try {
        fs.rmSync(full, { recursive: true, force: true })
      } catch {
        /* 文件被占用时保留并在自检中暴露问题 */
      }
    } else {
      pruneStale(full, keepRelPaths, rel)
    }
  }
}

const { entries, missing } = collect(ROOTS)
const keepRelPaths = new Set(entries.keys())
pruneStale(DEST, keepRelPaths)

fs.mkdirSync(DEST, { recursive: true })
for (const [relPath, item] of entries) {
  copyDir(item.srcDir, path.join(DEST, relPath), relPath)
}

// ---------------------------------------------------------------- 自检（硬失败）
const selfCheckErrors = []
const nested = []
for (const [relPath, item] of entries) {
  if (relPath.includes('node_modules/')) {
    const rootPkg = readJson(path.join(NM, item.name, 'package.json'))
    nested.push({ path: relPath, name: item.name, version: item.version, rootVersion: rootPkg?.version ?? null })
  }
  const lockEntry = lockPackages['node_modules/' + relPath]
  if (lockEntry?.version !== undefined && lockEntry.version !== item.version) {
    selfCheckErrors.push(`${item.name}: lockfile 版本 ${lockEntry.version} ≠ 收集版本 ${item.version}（${relPath}）`)
  }
  const destPkgDir = path.join(DEST, relPath)
  const destPkg = readJson(path.join(destPkgDir, 'package.json'))
  if (destPkg === undefined) {
    selfCheckErrors.push(`${item.name}: 目标缺少 package.json (${relPath})`)
    continue
  }
  const req = createRequire(path.join(destPkgDir, 'package.json'))
  for (const [dep, range] of Object.entries(destPkg.dependencies ?? {})) {
    try {
      let depPkgJson
      try {
        depPkgJson = req.resolve(dep + '/package.json')
      } catch {
        const entryJs = req.resolve(dep)
        let cur = path.dirname(entryJs)
        while (cur.length >= destPkgDir.length) {
          if (fs.existsSync(path.join(cur, 'package.json'))) {
            depPkgJson = path.join(cur, 'package.json')
            break
          }
          const next = path.dirname(cur)
          if (next === cur) break
          cur = next
        }
      }
      const resolvedVer = depPkgJson ? readJson(depPkgJson)?.version : undefined
      if (resolvedVer === undefined) throw new Error('找不到依赖 package.json')
      if (semver.validRange(range, { includePrerelease: true }) !== null && !semver.satisfies(resolvedVer, range, { includePrerelease: true })) {
        selfCheckErrors.push(`${relPath} 依赖 ${dep}@${range} 解析到不兼容版本 ${resolvedVer}（${depPkgJson}）`)
      }
    } catch (error) {
      selfCheckErrors.push(`${relPath} 无法解析依赖 ${dep}@${range}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

const totalBytes = dirSizeBytes(DEST)
const totalMb = totalBytes / (1024 * 1024)
const budgetMb = Number(process.env.WEXORA_SERVER_DEPS_BUDGET_MB ?? 220)
if (Number.isFinite(budgetMb) && budgetMb > 0 && totalMb > budgetMb) {
  selfCheckErrors.push(`体积超预算：${totalMb.toFixed(1)}MB > ${budgetMb}MB（WEXORA_SERVER_DEPS_BUDGET_MB 可调）`)
}

if (selfCheckErrors.length > 0) {
  console.error('[collect-server-deps] ✗ 依赖自检未通过：')
  for (const err of selfCheckErrors) console.error('  - ' + err)
  process.exit(1)
}

const manifest = {
  collectedAt: new Date().toISOString(),
  lockfileMtimeMs: (() => { try { return fs.statSync(path.join(ROOT, 'package-lock.json')).mtimeMs } catch { return 0 } })(),
  packageJsonMtimeMs: (() => { try { return fs.statSync(path.join(ROOT, 'package.json')).mtimeMs } catch { return 0 } })(),
  packages: [...entries.keys()].sort(),
  versions: Object.fromEntries([...entries].map(([rel, item]) => [rel, item.version])),
  nested,
  sizeMb: Number(totalMb.toFixed(2)),
  budgetMb,
}
fs.writeFileSync(path.join(DEST, '.wexora-collected.json'), JSON.stringify(manifest, null, 2), 'utf8')
console.log(
  `[collect-server-deps] 已收集并自检通过 ${entries.size} 个包（含嵌套 ${nested.length} 个）→ server/node_modules，` +
    `体积 ${totalMb.toFixed(1)}MB / 预算 ${budgetMb}MB` +
    (missing.length > 0 ? `；缺失可选依赖跳过 ${missing.length} 项` : ''),
)
