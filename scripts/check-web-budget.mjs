#!/usr/bin/env node
/**
 * 前端产物体积硬门禁（E-7）：`chunkSizeWarningLimit` 只是 Vite 警告、不会失败，
 * 真正的门禁由本脚本断言「最大 JS chunk ≤ bench/dist-budget.json 的 webMaxChunkKb」。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const budgetFile = path.resolve(ROOT, process.argv.find((a) => a.startsWith('--budget-file='))?.split('=')[1] ?? 'bench/dist-budget.json')
const webDir = path.resolve(ROOT, process.argv.find((a) => a.startsWith('--dir='))?.split('=')[1] ?? 'web/assets')
const budget = JSON.parse(fs.readFileSync(budgetFile, 'utf8'))
const maxKb = Number(process.env.WEXORA_WEB_MAX_CHUNK_KB ?? budget.webMaxChunkKb ?? 900)

const files = fs.readdirSync(webDir)
  .filter((name) => name.endsWith('.js'))
  .map((name) => ({ name, kb: fs.statSync(path.join(webDir, name)).size / 1024 }))
  .sort((a, b) => b.kb - a.kb)

if (files.length === 0) {
  console.error('✗ 未找到前端 JS 产物（先 npm run build:web）')
  process.exit(1)
}
const lazyCaps = budget.lazyChunkCaps ?? {}
const limitFor = (name) => {
  for (const [prefix, cap] of Object.entries(lazyCaps)) {
    if (name.startsWith(prefix)) return Number(cap)
  }
  return maxKb
}
const over = files.filter((f) => f.kb > limitFor(f.name))
console.log(`前端最大 5 个 chunk：` + files.slice(0, 5).map((f) => `${f.name}=${f.kb.toFixed(0)}KB`).join('、'))
if (over.length > 0) {
  console.error(`✗ 前端 chunk 超过硬预算 ${maxKb}KB：`)
  for (const f of over) console.error(`  - ${f.name}: ${f.kb.toFixed(1)}KB`)
  process.exit(1)
}
console.log(`✓ 前端所有 JS chunk 均在 ${maxKb}KB 预算内`)
