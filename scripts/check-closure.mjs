/**
 * 依赖闭包门禁（P3-3）。
 *
 * 检查 `server/src` 的裸模块 import 是否都在根 `package.json` 的
 * dependencies / devDependencies 里。防止「server 用了某个包，但打包时
 * 没被 collect-server-deps 收进去」这类运行时才炸的问题。
 *
 * 用法：node scripts/check-closure.mjs
 * 退出码：0 = 通过；1 = 有违规。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const allowed = new Set([
  ...Object.keys(rootPkg.dependencies ?? {}),
  ...Object.keys(rootPkg.devDependencies ?? {}),
])

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walk(full, out)
    } else if (/\.(?:ts|mts|cts)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const violations = []
for (const file of walk(path.join(ROOT, 'server/src'), [])) {
  const text = fs.readFileSync(file, 'utf8')
  // 只匹配真正的 import / export / require 语句。之前的正则匹配任意位置的
  // `from '...'`，会把 `required: ['from', 'to']` 这种字符串误判成裸模块。
  const importRe =
    /(?:^|\n)[ \t]*(?:(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"\n]+)['"]|require\(\s*['"]([^'"\n]+)['"]\s*\))/g
  for (const match of text.matchAll(importRe)) {
    const spec = match[1] ?? match[2]
    if (spec === undefined) continue
    if (spec.startsWith('node:')) continue
    if (spec.startsWith('.')) continue
    const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
    if (!allowed.has(pkg)) {
      violations.push(`${path.relative(ROOT, file)}: ${spec}`)
    }
  }
}

if (violations.length > 0) {
  console.error('✗ 依赖闭包违规（裸模块不在根 package.json 里）：')
  for (const violation of violations) console.error(`  - ${violation}`)
  process.exit(1)
}
console.log('✓ 依赖闭包检查通过')
