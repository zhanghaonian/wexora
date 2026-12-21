/**
 * 工具重试 / 熔断验证（P1-05 / P1-06）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-tool-retry.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')

const { delay, isCircuitOpen, recordToolOutcome, resetCircuit, retryDecision } = await import(
  path.join(SERVER_ROOT, 'dist', 'services', 'toolRetry.js')
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

check('read_file 超时可重试', retryDecision('read_file', 'TIMEOUT').retry === true)
check('read_file 参数错误不重试', retryDecision('read_file', 'INVALID_ARGUMENTS').retry === false)
check('write_file 不自动重试', retryDecision('write_file', 'TIMEOUT').retry === false)
check('web_fetch 网络错误可重试', retryDecision('web_fetch', 'NETWORK_BLOCKED').retry === true)
check('初始熔断关闭', isCircuitOpen('read_file') === false)

for (let index = 0; index < 5; index += 1) recordToolOutcome('read_file', true)
check('连续 5 次失败打开熔断', isCircuitOpen('read_file') === true)
check('熔断冷却期内保持打开', isCircuitOpen('read_file') === true)
check('resetCircuit 关闭熔断', resetCircuit('read_file') === 1 && isCircuitOpen('read_file') === false)

recordToolOutcome('read_file', true)
recordToolOutcome('read_file', false)
check('成功一次清零失败计数', isCircuitOpen('read_file') === false)

let delayed = false
await delay(1)
delayed = true
check('delay 可等待', delayed)

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
