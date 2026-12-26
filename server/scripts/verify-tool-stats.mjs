/**
 * 工具统计验证（P1-18）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-tool-stats.mjs
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')

const { listToolStats, recordToolCall, resetToolStats } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'toolStats.js')).href
)

resetToolStats()
recordToolCall('read_file', 10, false)
recordToolCall('read_file', 20, false)
recordToolCall('run_command', 30, true)

const stats = listToolStats()
const read = stats.find((item) => item.name === 'read_file')
const run = stats.find((item) => item.name === 'run_command')

const results = [
  ['read_file 调用次数', read?.calls === 2],
  ['read_file 平均耗时', read?.avgMs === 15],
  ['run_command 失败次数', run?.errors === 1],
  ['reset 返回数量', resetToolStats() === 2],
  ['reset 后清空', listToolStats().length === 0],
]

let failed = 0
for (const [name, ok] of results) {
  if (!ok) failed += 1
  console.log(`${ok ? '✓' : '✗'} ${name}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
