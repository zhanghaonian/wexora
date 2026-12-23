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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
  const text = fs.readFileSync(file, 'utf8')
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