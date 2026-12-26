/**
 * 依赖供应链检查（P0-17）。
 *
 * 用法：
 *   npm run sca
 *   node scripts/sca.mjs --allow-high   # 只报告，不在 high/critical 时失败
 *
 * 实现：调用 `npm audit --json`，解析 vulnerabilities；high / critical
 * 默认退出码 1，报告写到 `dist/sca-report.json`。网络不可用时退出码 2，
 * 避免把「审计不了」误判成「没有漏洞」。
 *
 * 口径：默认只审计**会打进安装包**的依赖（`--omit=dev`）——发版门禁只该为
 * 交付物负责，devDependencies 里的 vite / vitest 之类不该拦住出包。
 * 要看全量（含开发依赖）用 `node scripts/sca.mjs --include-dev`。
 */
import { npmAuditJson } from './lib/npm-audit.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const allowHigh = process.argv.includes('--allow-high')
const includeDev = process.argv.includes('--include-dev')

const auditArgs = includeDev ? ['audit', '--json'] : ['audit', '--json', '--omit=dev']
const audit = npmAuditJson(auditArgs, { cwd: ROOT })

const raw = audit.raw
if (raw.length === 0) {
  console.error('[sca] npm audit 没有输出（网络 / registry 不可用？）')
  console.error(audit.stderr.slice(0, 800))
  process.exit(2)
}

let report
try {
  report = JSON.parse(raw)
} catch (error) {
  console.error('[sca] npm audit 输出不是 JSON：', error)
  console.error(raw.slice(0, 800))
  process.exit(2)
}

const vulnerabilities = report.vulnerabilities ?? {}
const rows = Object.entries(vulnerabilities).map(([name, item]) => ({
  name,
  severity: item?.severity ?? 'unknown',
  via: Array.isArray(item?.via)
    ? item.via.map((entry) => (typeof entry === 'string' ? entry : entry?.title ?? entry?.url ?? '')).filter(Boolean)
    : [],
  range: item?.range ?? '',
  fixAvailable: item?.fixAvailable === true || typeof item?.fixAvailable === 'object',
}))

const counts = rows.reduce((acc, row) => {
  acc[row.severity] = (acc[row.severity] ?? 0) + 1
  return acc
}, {})

const outDir = path.join(ROOT, 'dist')
fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(
  path.join(outDir, 'sca-report.json'),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      scope: includeDev ? 'all' : 'production',
      command: `npm ${auditArgs.join(' ')}`,
      metadata: report.metadata ?? {},
      rows,
    },
    null,
    2,
  ),
  'utf8',
)

console.log('[sca] 漏洞统计：', counts)
for (const row of rows) {
  console.log(`  - [${row.severity}] ${row.name}@${row.range}${row.fixAvailable ? ' (可修复)' : ''}`)
  for (const via of row.via.slice(0, 3)) console.log(`      via: ${via}`)
}
console.log(`[sca] 报告：${path.join(outDir, 'sca-report.json')}`)

const blocking = (counts.critical ?? 0) + (counts.high ?? 0)
if (blocking > 0 && !allowHigh) {
  console.error(`[sca] 发现 ${blocking} 个 high/critical 漏洞；加 --allow-high 可只报告不失败。`)
  process.exit(1)
}
