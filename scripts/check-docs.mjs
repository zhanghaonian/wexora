/**
 * 文档链接检查（P5-8）。
 *
 * 之前 README 引用了不存在的 CONTRIBUTING.md / SECURITY.md，
 * BOT_FEATURE_PLAN.md 引用了不存在的 AGENT_CAPABILITY_PLAN.md——
 * 文档承诺了内容但内容不在，比单纯缺失更伤信任。
 *
 * 用法：
 *   node scripts/check-docs.mjs
 *
 * 检查范围：仓库根的 .md + docs/ 下的 .md（不递归 node_modules / dist）。
 * 只校验**相对路径**链接（`./x.md`、`../docs/y.md`、`x.md`）；
 * http(s) 与纯锚点（`#...`）跳过。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.WEXORA_DOCS_CHECK_ROOT
  ? path.resolve(process.env.WEXORA_DOCS_CHECK_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function collect(dir, out, depth = 0) {
  if (depth > 3) return out
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collect(full, out, depth + 1)
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
  }
  return out
}

const LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

const files = collect(ROOT, [])
const broken = []
let checked = 0

for (const file of files) {
  const raw = fs.readFileSync(file, 'utf8')
  // 忽略围栏代码块与行内代码里的示例链接（如 `@[label](dsh-session:<base64url>)`），它们不是真实文件链接。
  const blank = (s) => s.replace(/[^\n]/g, ' ')
  const text = raw.replace(/```[\s\S]*?```/g, blank).replace(/`[^`\n]*`/g, blank)
  for (const match of text.matchAll(LINK_RE)) {
    const target = match[1]
    if (target === undefined) continue
    // 跳过外部链接、锚点、mail最、绝对路径。
    if (/^(?:https?:|mailto:|#|\/)/i.test(target)) continue
    const clean = target.split('#')[0]
    if (clean === undefined || clean.length === 0) continue
    checked += 1
    const resolved = path.resolve(path.dirname(file), decodeURIComponent(clean))
    if (!fs.existsSync(resolved)) {
      broken.push(`${path.relative(ROOT, file)} → ${target}`)
    }
  }
}

if (broken.length > 0) {
  console.error('✗ 文档死链：')
  for (const item of broken) console.error(`  - ${item}`)
  process.exit(1)
}
console.log(`✓ 文档链接检查通过（${files.length} 个文件，${checked} 条相对链接）`)

// ---------------------------------------------------------------- 版本一致
// 文档里声明的「客户端栈版本」必须与 package.json 锁定的 dsh 版本一致。
// 之前 BOT_FEATURE_PLAN.md 写「UI 对齐目标 0.2.3-alpha.4」，而 package.json
// 锁的是 0.1.1-rc.2——读者会以为客户端栈已经升级了。
//
// 只校验显式声明（`客户端栈：dsh X.Y.Z`），不校验正文里的泛指
// （「dsh 0.1.1 无原生头」这种省略写法不算错）。
const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const dshVersions = new Set(
  Object.entries({ ...rootPkg.dependencies, ...rootPkg.devDependencies })
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    .map(([, value]) => String(value).replace(/^[\^~]/, '')),
)

const DECLARED_RE = /客户端栈[^\n]{0,20}?dsh\s+(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/g
const mismatched = []
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  for (const match of text.matchAll(DECLARED_RE)) {
    const version = match[1]
    if (version === undefined) continue
    if (!dshVersions.has(version)) {
      mismatched.push(`${path.relative(ROOT, file)} → ${version}（package.json 锁定：${[...dshVersions].join(' / ')}）`)
    }
  }
}

if (mismatched.length > 0) {
  console.error('✗ 文档声明的客户端栈版本与 package.json 不一致：')
  for (const item of mismatched) console.error(`  - ${item}`)
  process.exit(1)
}
console.log('✓ 文档版本与 package.json 一致')

// ---------------------------------------------------------------- E-10 / E-12：事实与计数一致性
const factErrors = []
const rawCache = new Map()
function rawText(file) {
  if (!rawCache.has(file)) rawCache.set(file, fs.readFileSync(file, 'utf8'))
  return rawCache.get(file)
}
function lineAt(file, index) {
  return `${path.relative(ROOT, file)}:${rawText(file).slice(0, index).split('\n').length}`
}

// 1) CHANGELOG 存在且含当前版本段落
const changelogFile = path.join(ROOT, 'CHANGELOG.md')
if (!fs.existsSync(changelogFile)) {
  factErrors.push('CHANGELOG.md 不存在（E-10：PR 模板与 release.yml 要求同步 CHANGELOG）')
} else {
  const ch = fs.readFileSync(changelogFile, 'utf8')
  const curVer = String(rootPkg.version)
  const escaped = curVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!new RegExp(`^## \\[${escaped}\\]`, 'm').test(ch)) {
    factErrors.push(`CHANGELOG.md 缺少当前版本段落 ## [${curVer}]`)
  }
}

// 2) 三处版本一致 + HOST_VERSION 单一来源（复用 check-version.mjs 同一实现）
const { collectVersionIssues } = await import('./check-version.mjs')
for (const issue of await collectVersionIssues(ROOT)) factErrors.push(`版本一致性：${issue}`)

// 3) E2E 用例编号连续无缺口（e2e/run.mjs）
const e2eFile = path.join(ROOT, 'e2e', 'run.mjs')
if (!fs.existsSync(e2eFile)) {
  factErrors.push('e2e/run.mjs 不存在')
} else {
  const e2eText = rawText(e2eFile)
  const ids = []
  for (const m of e2eText.matchAll(/test\(\s*['"]E(\d+)['"]/g)) {
    ids.push({ n: Number(m[1]), idx: m.index ?? 0 })
  }
  ids.sort((a, b) => a.n - b.n)
  ids.forEach((item, i) => {
    if (item.n !== i + 1) factErrors.push(`${lineAt(e2eFile, item.idx)} E2E 用例编号不连续：期望 E${String(i + 1).padStart(2, '0')} 附近，实得 E${item.n}`)
  })
}

// 4) 后端依赖布局：server/package.json 的 dependencies 必须为空，且 SECURITY.md 不得指错位置
const serverPkgFile = path.join(ROOT, 'server', 'package.json')
const serverPkg = JSON.parse(fs.readFileSync(serverPkgFile, 'utf8'))
if (serverPkg.dependencies !== undefined && Object.keys(serverPkg.dependencies).length > 0) {
  factErrors.push('server/package.json 出现了 dependencies（后端依赖布局变更，必须同步 SECURITY.md 与打包脚本）')
}
const secFile = path.join(ROOT, 'SECURITY.md')
if (fs.existsSync(secFile)) {
  const secText = rawText(secFile)
  const badIdx = secText.indexOf('后端依赖在 `server/package.json`')
  if (badIdx >= 0) factErrors.push(`${lineAt(secFile, badIdx)} SECURITY.md 仍声称后端依赖在 server/package.json（实际在根 package.json）`)
}

// 5) CONTRIBUTING dev 后端热更描述 ↔ package.json dev:server 脚本互查
const contribFile = path.join(ROOT, 'CONTRIBUTING.md')
const pkgScripts = rootPkg.scripts ?? {}
const devServerCmd = String(pkgScripts['dev:server'] ?? '')
const devHasWatch = /dev-server-watch|--watch/.test(devServerCmd)
if (fs.existsSync(contribFile)) {
  const cText = rawText(contribFile)
  const idx = cText.indexOf('tsc --watch')
  if (devHasWatch && idx < 0) {
    factErrors.push(`${path.relative(ROOT, contribFile)} CONTRIBUTING.md 未写明后端 tsc --watch，但 dev:server 已是 watch 模式`)
  }
  if (!devHasWatch && idx >= 0) {
    factErrors.push(`${lineAt(contribFile, idx)} CONTRIBUTING.md 声称后端是 tsc --watch，但 package.json dev:server 没有 watch（${devServerCmd}）`)
  }
}

// 6) OPS.md 60s 自动检查 ↔ updater.ts 60_000 定时器
const opsFile = path.join(ROOT, 'docs', 'OPS.md')
const updaterFile = path.join(ROOT, 'shell', 'src', 'updater.ts')
if (fs.existsSync(opsFile) && fs.existsSync(updaterFile)) {
  const opsText = rawText(opsFile)
  const idx = opsText.indexOf('60s 自动检查')
  if (idx >= 0 && !rawText(updaterFile).includes('60_000')) {
    factErrors.push(`${lineAt(opsFile, idx)} OPS.md 写「60s 自动检查」，但 shell/src/updater.ts 没有 60_000 定时器`)
  }
}

// 7) 定向计数断言（GAP-ANALYSIS P5 段三个固定写法 ↔ 磁盘真值；风险项约定不做全仓泛匹配）
const gapFile = path.join(ROOT, 'docs', 'GAP-ANALYSIS-VS-CLAUDE-CODEX-WORKBUDDY-PI.md')
if (fs.existsSync(gapFile)) {
  const testFiles = fs.readdirSync(path.join(ROOT, 'server', 'tests')).filter((n) => n.endsWith('.test.ts')).length
  const verifyFiles = fs.readdirSync(path.join(ROOT, 'server', 'scripts')).filter((n) => /^verify-.*\.mjs$/.test(n)).length
  const e2eCount = fs.existsSync(e2eFile) ? [...rawText(e2eFile).matchAll(/test\(\s*['"]E(\d+)['"]/g)].length : 0
  const gText = rawText(gapFile)
  const checks = [
    { re: /vitest，(\d+) 个测试文件/g, expected: testFiles, label: `测试文件数=${testFiles}` },
    { re: /测试是 (\d+) 个手写 `verify-\*\.mjs` 脚本 \+ (\d+) 个 E2E 用例/g, expected: [verifyFiles, e2eCount], label: `verify-*.mjs=${verifyFiles}, E2E=${e2eCount}` },
    { re: /`server\/scripts\/verify-\*\.mjs`（(\d+) 个）/g, expected: verifyFiles, label: `verify-*.mjs=${verifyFiles}` },
  ]
  for (const item of checks) {
    for (const m of gText.matchAll(item.re)) {
      const actual = m.length > 2 ? [Number(m[1]), Number(m[2])] : Number(m[1])
      const ok = Array.isArray(item.expected) ? Array.isArray(actual) && actual.every((v, i) => v === item.expected[i]) : actual === item.expected
      if (!ok) factErrors.push(`${lineAt(gapFile, m.index ?? 0)} GAP-ANALYSIS 计数与代码不符（文档=${JSON.stringify(actual)}，实测 ${item.label}）`)
    }
  }
}

if (factErrors.length > 0) {
  console.error('✗ 文档事实 / 计数一致性检查失败：')
  for (const item of factErrors) console.error(`  - ${item}`)
  process.exit(1)
}
console.log('✓ CHANGELOG / 版本一致 / E2E 编号 / 依赖布局 / dev 热更 / 60s 检查 / 定向计数全部一致')