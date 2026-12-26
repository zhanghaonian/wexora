/**
 * 依赖闭包门禁（P3-3，E-3 扩展到 shell/src 与 src）。
 *
 * 检查 `server/src`、`shell/src`、`src` 的裸模块 import 是否都在根 `package.json`
 * dependencies / devDependencies 里。防止「server 用了某个包，但打包时没被
 * collect-server-deps 收进去」这类运行时才炸的问题。
 *
 * 差异规则（E-3）：
 *   - `server/src` 严格按根 package.json（服务端不经过前端 bundler）；
 *   - `shell/src` / `src` 走 esbuild / Vite bundle 解析，额外放行 `@/` 源码别名、
 *     `node:` 或裸 Node 内建模块，以及根 `node_modules` 里可解析的打包依赖
 *     （含 `@deepseek-ai/*`）。
 *
 * 用法：node scripts/check-closure.mjs
 * 退出码：0 = 通过；1 = 有违规。
 */
import fs from 'node:fs'
import path from 'node:path'
import { isBuiltin } from 'node:module'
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
    } else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const violations = []
for (const relDir of ['server/src', 'shell/src', 'src']) {
  for (const file of walk(path.join(ROOT, relDir), [])) {
    const text = fs.readFileSync(file, 'utf8')
    // 只匹配真正的 import / export / require 语句，避免字符串里的 from 误判。
    const importRe =
      /(?:^|\n)[ \t]*(?:(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"\n]+)['"]|require\(\s*['"]([^'"\n]+)['"]\s*\))/g
    for (const match of text.matchAll(importRe)) {
      const spec = match[1] ?? match[2]
      if (spec === undefined) continue
      if (isBuiltin(spec) || spec.startsWith('node:')) continue
      if (spec.startsWith('.') || spec.startsWith('@/')) continue
      if (spec.includes('${')) continue
      const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
      if (allowed.has(pkg)) continue
      if (relDir !== 'server/src') {
        // bundler 解析的目录：根 node_modules 中存在即可被打包（含 @deepseek-ai/* 与 jszip 等）。
        if (fs.existsSync(path.join(ROOT, 'node_modules', pkg, 'package.json'))) continue
      }
      violations.push(`${path.relative(ROOT, file)}: ${spec}`)
    }
  }
}

if (violations.length > 0) {
  console.error('✗ 依赖闭包违规（裸模块不在根 package.json 里）：')
  for (const violation of violations) console.error(`  - ${violation}`)
  process.exit(1)
}
console.log('✓ 依赖闭包检查通过（server/src, shell/src, src）')
