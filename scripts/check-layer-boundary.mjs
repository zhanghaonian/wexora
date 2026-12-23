/**
 * 分层边界门禁（P3-3）。
 *
 * 规则：
 *   - `server/src` 不许 import 前端 `src/`；
 *   - `src/`（前端）不许 import `server/src` 的内部模块；
 *   - `shell/src` 不许 import `server/src` 的内部模块；
 *   - 允许 `server/src` 之间互相 import。
 *
 * 用法：node scripts/check-layer-boundary.mjs
 * 退出码：0 = 通过；1 = 有违规。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const RULES = [
  {
    name: 'server → 前端',
    dir: 'server/src',
    forbidden: /(?:from|require\()\s*['"][^'"]*\/(?:src|web)\//,
    message: 'server/src 不许 import 前端 src/ 或 web/',
  },
  {
    name: '前端 → server',
    dir: 'src',
    forbidden: /(?:from|require\()\s*['"][^'"]*\/server\//,
    message: '前端 src/ 不许 import server/ 内部模块',
  },
  {
    name: 'shell → server',
    dir: 'shell/src',
    forbidden: /(?:from|require\()\s*['"][^'"]*\/server\//,
    message: 'shell/src 不许 import server/ 内部模块',
  },
]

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
for (const rule of RULES) {
  const files = walk(path.join(ROOT, rule.dir), [])
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    if (rule.forbidden.test(text)) {
      violations.push(`${rule.name}: ${path.relative(ROOT, file)} — ${rule.message}`)
    }
  }
}

if (violations.length > 0) {
  console.error('✗ 分层边界违规：')
  for (const violation of violations) console.error(`  - ${violation}`)
  process.exit(1)
}
console.log('✓ 分层边界检查通过')
