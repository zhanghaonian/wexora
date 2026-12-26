#!/usr/bin/env node
/**
 * E-11：`any` 用量预算（不得增长）。
 *
 * 存量 `any` 一次性基线化到 `scripts/any-budget.json`（`node scripts/check-any-budget.mjs --write-baseline` 更新基线），
 * `npm run check` 校验三桶计数均不超过基线；减少 `any` 后可通过 `--write-baseline` 收紧预算。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE_FILE = path.join(ROOT, 'scripts', 'any-budget.json')

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !/\.test\.tsx?$/.test(entry.name)) out.push(full)
  }
  return out
}

export function countAnyUsage() {
  const files = [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'server', 'src')), ...walk(path.join(ROOT, 'shell', 'src'))]
  let typeAny = 0
  let castAny = 0
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    for (const m of text.matchAll(/:\s*any\b/g)) typeAny += 1
    for (const m of text.matchAll(/\bas\s+(?:any|unknown\s+as)\b/g)) castAny += 1
  }
  return { typeAny, castAny, total: typeAny + castAny }
}

const current = countAnyUsage()
if (process.argv.includes('--write-baseline')) {
  fs.writeFileSync(BASELINE_FILE, JSON.stringify({ ...current, updatedAt: new Date().toISOString() }, null, 2) + '\n')
  console.log(`any 基线已写入：typeAny=${current.typeAny} castAny=${current.castAny} total=${current.total}`)
  process.exit(0)
}

if (!fs.existsSync(BASELINE_FILE)) {
  console.error('缺少 scripts/any-budget.json，请先运行 node scripts/check-any-budget.mjs --write-baseline')
  process.exit(2)
}
const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'))
const problems = []
for (const key of ['typeAny', 'castAny', 'total']) {
  if (current[key] > baseline[key]) problems.push(`${key}: ${current[key]} > 基线 ${baseline[key]}`)
}
if (problems.length > 0) {
  console.error('✗ any 用量超过基线预算：')
  for (const item of problems) console.error(`  - ${item}`)
  process.exit(1)
}
console.log(`✓ any 预算通过：typeAny=${current.typeAny}/${baseline.typeAny} castAny=${current.castAny}/${baseline.castAny}`)
