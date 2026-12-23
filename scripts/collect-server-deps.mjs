/**
 * 收集后端（server/）运行时需要的 npm 包，复制到 server/node_modules。
 *
 * 背景：打包态下后端入口是 resources/server/dist/index.js，Node 的 ESM 解析
 * 只会沿 resources/server 往上找 node_modules；仓库根的 node_modules 不在
 * 解析路径里。装到别处（portable 解压到 %TEMP%、NSIS 装到 Program Files）
 * 就会 ERR_MODULE_NOT_FOUND: @deepseek-ai/cordis。
 *
 * 这里从后端实际 import 的包出发，递归收集 dependencies 闭包，复制到
 * server/node_modules，再由 electron-builder 的 extraResources 打进包。
 *
 * 用法：node scripts/collect-server-deps.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NM = path.join(ROOT, 'node_modules')
const DEST = path.join(ROOT, 'server', 'node_modules')

/**
 * 后端运行时 import 的包（静态 + 动态）。
 * 动态 import 的 dsh 包缺失时后端只降级（宿主行 skip），但能加载就加载。
 */
const ROOTS = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-fs-local',
  '@deepseek-ai/dsh-home-paths',
  '@deepseek-ai/dsh-tool-todo',
  'js-yaml',
]

/**
 * dsh-base 的 cordis.patch.yml 里每一行都是一个宿主服务插件。这些包在各自
 * package.json 里常常只声明为 devDependencies（由宿主 profile 提供），
 * 只跟 dependencies 闭包会漏掉它们 —— 打包后就会「模块加载失败：Cannot find
 * package '@deepseek-ai/dsh-scope'」。这里把 patch 里出现的包名一并作为根。
 */
function basePatchRoots() {
  const file = path.join(NM, '@deepseek-ai', 'dsh-base', 'cordis.patch.yml')
  try {
    const text = fs.readFileSync(file, 'utf8')
    return [...text.matchAll(/name:\s*'([^']+)'/g)]
      .map((m) => m[1])
      // 行名可能是「包名/子路径」（如 .../list-agents），只保留包名本身。
      .filter((name) => name.startsWith('@') ? name.split('/').length <= 2 : !name.includes('/'))
  } catch {
    return []
  }
}

/** 仓库根 package.json 里声明的 @deepseek-ai 依赖（后端可能动态 import）。 */
function manifestRoots() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    return Object.keys(pkg.dependencies ?? {}).filter((name) => name.startsWith('@deepseek-ai/'))
  } catch {
    return []
  }
}

ROOTS.push(...basePatchRoots(), ...manifestRoots())

function packageJson(name) {
  const file = path.join(NM, name, 'package.json')
  if (!fs.existsSync(file)) return undefined
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 递归收集 dependencies 闭包（只跟 dependencies，不跟 peer/dev/optional）。 */
function collect(roots) {
  const seen = new Set()
  const queue = [...roots]
  const missing = []
  while (queue.length > 0) {
    const name = queue.shift()
    if (name === undefined || seen.has(name)) continue
    const pkg = packageJson(name)
    if (pkg === undefined) {
      missing.push(name)
      continue
    }
    seen.add(name)
    for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push(dep)
  }
  return { seen, missing }
}

/** 运行时用不到的产物：sourcemap / 类型声明 / 仓库元数据，省几十 MB 与安装时间。 */
const SKIP_DIRS = new Set(['.github', '.git', 'docs', 'test', 'tests', '__tests__', 'examples', 'benchmark', 'benchmarks'])

/**
 * 按「包名/子路径」精确排除的目录。
 *
 * 不能按目录名一刀切：`build`/`src` 是很多包的运行时入口（@opentelemetry/*、
 * @aws-crypto/*、@deepseek-ai/cordis 都从 build/ 或 src/ 加载）。这里只排除
 * node-pty 的 node-gyp 源码构建树 —— 发布包用的是 prebuilds 里的预编译产物，
 * 那套 Visual Studio 工程 / gyp 配置（21MB）运行时用不到。
 */
const SKIP_PATHS = new Set(['node-pty/build', 'node-pty/src', 'node-pty/typings'])

/**
 * 运行时用不到的文件后缀。
 *
 * TS 源码（.ts/.mts/.cts）在发布包里只作类型参考，Node 运行时只加载编译后的
 * .js/.mjs/.cjs；README/CHANGELOG 等 .md 也不参与运行。portable 版要把上万个
 * 文件塞进 7z 逐个处理，文件数直接决定启动耗时，这里能砍掉近一半。
 */
const SKIP_EXTS = ['.map', '.d.ts', '.ts', '.mts', '.cts', '.md', '.markdown']

/**
 * 非 Windows 平台的原生二进制目录。
 *
 * node-pty / sharp 这类包会同时带上 darwin/linux/arm64 的预编译产物，Wexora
 * 只跑 win32-x64，其余几份纯属死重（node-pty 一家就 24MB）。
 */
const SKIP_PLATFORM_DIRS = new Set([
  'darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'linux-ia32',
  'win32-arm64', 'win32-ia32', 'freebsd-x64', 'openbsd-x64', 'sunos-x64',
  'android-arm', 'android-arm64', 'android-ia32', 'android-x64',
])

/** rel 是相对「包根」的路径，用于 SKIP_PATHS 的精确匹配。 */
function copyDir(from, to, rel = '') {
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (SKIP_PLATFORM_DIRS.has(entry.name)) continue
      if (SKIP_PATHS.has(childRel)) continue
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

const { seen, missing } = collect(ROOTS)
if (missing.length > 0) {
  console.warn(`[collect-server-deps] 跳过缺失包（可选依赖）：${missing.join(', ')}`)
}

// 这里以前先 rmSync 整个 DEST 再全量复制。上万个文件在一次构建里被删掉，
// 既慢，又会被 IDE / 安全软件的文件删除钩子拦下（SAFE_DELETE_BULK_CONFIRM_REQUIRED），
// 导致 npm run pack 在收集依赖这一步直接失败。改为增量覆盖复制：同名文件会被
// 新版本覆盖，运行时按包名解析，残留的旧包只会多占一点体积，不会导致模块缺失。
fs.mkdirSync(DEST, { recursive: true })
for (const name of seen) {
  const from = path.join(NM, name)
  const to = path.join(DEST, name)
  copyDir(from, to, name)
}

const count = seen.size
fs.writeFileSync(
  path.join(DEST, '.wexora-collected.json'),
  JSON.stringify({ collectedAt: new Date().toISOString(), packages: [...seen].sort() }, null, 2),
)
console.log(`[collect-server-deps] 已收集 ${count} 个包 -> server/node_modules（增量覆盖）`)
