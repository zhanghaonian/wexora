/**
 * X-9(c) 记忆 prune 「或」条件验证：importance 0.5 / 40 天未命中 / hit_count 0 → prune(30, 0.3).removed === 1。
 * 用法（先 `npm run build:server`）：node server/scripts/verify-memory-prune.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-memory-prune-'))
process.env.WEXORA_SERVER_DATA = tmp

const { MemoryService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'memory.js')).href)
const memory = new MemoryService()
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

try {
  const nowSec = Date.now() / 1000
  const target = memory.remember({ text: '四十天未命中的普通记忆', tags: ['project'], weight: 1 })
  // 再插两条对照：一条高重要性（不应被 stale 分支删），一条新近未命中但不满 90 天（不应被 never-hit 分支删）
  const pinned = memory.remember({ text: '用户钉住的重要偏好', tags: ['preference'], weight: 1 })
  const fresh = memory.remember({ text: '刚写入的普通记忆', tags: ['project'], weight: 1 })

  memory.store.facts.find((f) => f.id === target.id).importance = 0.5
  memory.store.facts.find((f) => f.id === target.id).updated_at = nowSec - 40 * 86400
  memory.store.facts.find((f) => f.id === target.id).hit_count = 0
  memory.store.facts.find((f) => f.id === pinned.id).updated_at = nowSec - 40 * 86400
  memory.store.facts.find((f) => f.id === fresh.id).updated_at = nowSec - 10 * 86400

  const res = memory.prune(30, 0.3)
  check('prune(30, 0.3).removed === 1 且返回 removedIds', res.removed === 1 && Array.isArray(res.removedIds) && res.removedIds.length === 1, JSON.stringify(res))
  check('被删的正是 importance 0.5 / 40 天未命中的目标条目', res.removedIds[0] === target.id, JSON.stringify(res.removedIds))

  // 第三条：90 天以上从未命中、importance 0.7 也会被 never-hit 分支清理
  const veryOld = memory.remember({ text: '九十天以上从未被召回的记忆', tags: ['note'], weight: 2 })
  memory.store.facts.find((f) => f.id === veryOld.id).updated_at = nowSec - 100 * 86400
  memory.store.facts.find((f) => f.id === veryOld.id).hit_count = 0
  const res2 = memory.prune(30, 0.3)
  check('90 天以上 hit_count=0 的记忆也被清理', res2.removed === 1 && res2.removedIds[0] === veryOld.id, JSON.stringify(res2))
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
