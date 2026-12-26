/**
 * X-9(b) 记忆双判据去重验证：「用户偏好 TypeScript 后端」与「用户偏好 TypeScript 前端」不合并。
 * 用法（先 `npm run build:server`）：node server/scripts/verify-memory-dedup.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-memory-dedup-'))
process.env.WEXORA_SERVER_DATA = tmp

const { MemoryService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'memory.js')).href)
const memory = new MemoryService()
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

try {
  memory.remember({ text: '用户偏好 TypeScript 后端', tags: ['preference'], source: 'user' })
  memory.remember({ text: '用户偏好 TypeScript 前端', tags: ['preference', 'ui'], source: 'user' })
  const afterTwo = memory.stats().total
  check('共享「用户偏好」但语义不同的两条记忆不合并（total === 2）', afterTwo === 2, `total=${afterTwo}`)

  // 精确相同文本合并，且不覆盖原 tags（并集）
  const firstText = '用户偏好 TypeScript 后端'
  memory.remember({ text: firstText, tags: ['backend'], source: 'user' })
  const facts = memory.exportFacts().facts
  check('完全相同文本仍去重为一条', facts.length === 2, `count=${facts.length}`)
  const merged = facts.find((f) => f.text === firstText)
  check('合并保留原文并合并 tags', merged !== undefined && merged.tags.includes('preference') && merged.tags.includes('backend'), JSON.stringify(merged?.tags))
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
