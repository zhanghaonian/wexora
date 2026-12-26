/**
 * 工具重试 / 熔断验证（P1-05 / P1-06）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-tool-retry.mjs
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')

const { delay, isCircuitOpen, recordToolOutcome, resetCircuit, retryDecision } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'toolRetry.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

check('read_file 超时可重试', retryDecision('read_file', 'TIMEOUT').retry === true)
check('read_file 参数错误不重试', retryDecision('read_file', 'INVALID_ARGUMENTS').retry === false)
check('write_file 不自动重试', retryDecision('write_file', 'TIMEOUT').retry === false)
check('web_fetch 网络错误可重试', retryDecision('web_fetch', 'WEB_NETWORK_ERROR').retry === true)
check('web_fetch 内网拦截 NETWORK_BLOCKED 不重试', retryDecision('web_fetch', 'NETWORK_BLOCKED').retry === false)
check('web_fetch allowlist 拒绝 NETWORK_NOT_ALLOWED 不重试', retryDecision('web_fetch', 'NETWORK_NOT_ALLOWED').retry === false)
check('job_output TIMEOUT 不重试', retryDecision('job_output', 'TIMEOUT').retry === false)
resetCircuit('web_fetch')
for (let index = 0; index < 5; index += 1) recordToolOutcome('web_fetch', true, 'NETWORK_BLOCKED', 's1')
check('连续 5 次 NETWORK_BLOCKED 不打开熔断', isCircuitOpen('web_fetch', 's1') === false)
resetCircuit('web_fetch')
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
