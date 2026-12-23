/**
 * 协议兼容门禁（P3-3）。
 *
 * 检查：
 *   - RPC 方法名不重复（重复注册会被后一个静默覆盖）；
 *   - 方法名符合 `domain.method` 约定；
 *   - 方法总数不低于基线（防止误删一整组方法）。
 *
 * 用法：node scripts/check-protocol-compat.mjs
 * 退出码：0 = 通过；1 = 有违规。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE = Number(process.env.WEXORA_RPC_BASELINE ?? 100)

const files = [path.join(ROOT, 'server/src/methods.ts')]
const methodsDir = path.join(ROOT, 'server/src/methods')
if (fs.existsSync(methodsDir)) {
  for (const entry of fs.readdirSync(methodsDir)) {
    if (entry.endsWith('.ts')) files.push(path.join(methodsDir, entry))
  }
}

const methods = new Map()
const duplicates = []
const badNames = []
/**
 * 允许的「stub → 真实实现」覆盖：`methods.ts` 里先注册一个占位，域模块
 * （`methods/<domain>.ts`）再注册真实实现。后注册的赢，这是刻意的。
 * 新增覆盖要在这里登记，避免把真正的重复注册放过去。
 */
const ALLOWED_DUPLICATES = new Set([
  'subagent.list',
  'subagent.history',
  'subagent.prompt',
  'subagent.interrupt',
])
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  for (const match of text.matchAll(/'([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)'\s*:/g)) {
    const name = match[1]
    if (!/^[a-z][a-zA-Z0-9]*\.[a-zA-Z0-9.]+$/.test(name)) badNames.push(`${name} (${path.relative(ROOT, file)})`)
    if (methods.has(name)) {
      if (!ALLOWED_DUPLICATES.has(name)) {
        duplicates.push(`${name}: ${path.relative(ROOT, methods.get(name))} 与 ${path.relative(ROOT, file)}`)
      }
    } else {
      methods.set(name, file)
    }
  }
}

const problems = []
if (duplicates.length > 0) {
  problems.push('重复注册的 RPC 方法：')
  for (const item of duplicates) problems.push(`  - ${item}`)
}
if (badNames.length > 0) {
  problems.push('不符合 domain.method 命名的方法：')
  for (const item of badNames) problems.push(`  - ${item}`)
}
if (methods.size < BASELINE) {
  problems.push(`RPC 方法数 ${methods.size} 低于基线 ${BASELINE}（可能误删了一整组方法）`)
}

if (problems.length > 0) {
  console.error('✗ 协议兼容检查失败：')
  for (const problem of problems) console.error(problem)
  process.exit(1)
}
console.log(`✓ 协议兼容检查通过（${methods.size} 个 RPC 方法）`)
