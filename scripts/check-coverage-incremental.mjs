#!/usr/bin/env node
/**
 * E-5：增量覆盖率门禁。
 *
 * 读 Vitest `--coverage` 产出的 `coverage/coverage-summary.json`（json-summary reporter），
 * 与入库基线 `bench/coverage-baseline.json` 对比：
 *   - total 行覆盖率下降 > MAX_DROP_PCT（默认 5 个百分点）→ exit 1；
 *   - 任一基线已跟踪文件行覆盖率下降 > MAX_DROP_PCT → exit 1；
 *   - 基线有、当前没有的文件（源码或测试被删导致从 include 消失）→ exit 1。
 *
 * 用法：
 *   node scripts/check-coverage-incremental.mjs                    # 门禁校验
 *   node scripts/check-coverage-incremental.mjs --update-baseline  # 用当前结果刷新基线
 *   node scripts/check-coverage-incremental.mjs --summary <path> --baseline <path>  # 测试用覆盖路径
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const argValue = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const toPosixRel = (key) => {
  if (key === 'total') return 'total'
  const rel = path.isAbsolute(key) ? path.relative(ROOT, key) : key
  return rel.replace(/\\/g, '/')
}

const summaryPath = path.resolve(ROOT, argValue('--summary', 'coverage/coverage-summary.json'))
const baselinePath = path.resolve(ROOT, argValue('--baseline', 'bench/coverage-baseline.json'))
const MAX_DROP_PCT = Number(process.env.WEXORA_COVERAGE_MAX_DROP_PCT ?? 5)

if (!fs.existsSync(summaryPath)) {
  console.error(`✗ 找不到覆盖率摘要 ${path.relative(ROOT, summaryPath)}；先运行 npm run test:coverage`)
  process.exit(2)
}
const raw = JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
const current = {}
for (const [key, val] of Object.entries(raw)) {
  current[toPosixRel(key)] = Number(val.lines.pct)
}

if (argv.includes('--update-baseline')) {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true })
  fs.writeFileSync(baselinePath, JSON.stringify({ lines: current }, null, 2) + '\n', 'utf8')
  console.log(`✓ 已更新覆盖率基线 ${path.relative(ROOT, baselinePath)}（${Object.keys(current).length - 1} 个文件，total=${current.total}%）`)
  process.exit(0)
}

if (!fs.existsSync(baselinePath)) {
  console.error(`✗ 找不到覆盖率基线 ${path.relative(ROOT, baselinePath)}；用 --update-baseline 生成`)
  process.exit(2)
}
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')).lines || {}
const problems = []
for (const [file, prev] of Object.entries(baseline)) {
  if (!(file in current)) {
    problems.push(`${file} 不在本次覆盖率统计中（基线 ${prev}%）`)
    continue
  }
  const drop = Number((prev - current[file]).toFixed(2))
  if (drop > MAX_DROP_PCT) {
    problems.push(`${file} 行覆盖率从 ${prev}% 降至 ${current[file]}%（下降 ${drop} > ${MAX_DROP_PCT} 个百分点）`)
  }
}
if (problems.length > 0) {
  console.error(`✗ 增量覆盖率门禁未通过（阈值：下降 > ${MAX_DROP_PCT} 个百分点）：`)
  for (const p of problems) console.error('  - ' + p)
  process.exit(1)
}
console.log(`✓ 增量覆盖率门禁通过（total ${current.total}%，基线 ${baseline.total ?? 'n/a'}%，${Object.keys(baseline).length - 1} 个跟踪文件降幅均 ≤ ${MAX_DROP_PCT}）`)
