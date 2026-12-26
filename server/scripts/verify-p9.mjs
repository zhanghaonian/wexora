/**
 * P9 可观测性 / 评估 / 运营验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p9.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p9-'))
process.env.WEXORA_SERVER_DATA = tmp

const { recordUsage, listUsage, usageSummary } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'usage.js')).href)
const { recordTurn, recordError, metricsSnapshot } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'metrics.js')).href)
const { saveEvalCases, runEval, listEvalCases } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'eval.js')).href)
const { recordFeedback, feedbackStats, listFeedback } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'feedback.js')).href)
const { runModelCompare } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'modelCompare.js')).href)
const { recordCrash, listCrashes } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'crash.js')).href)
const { setTelemetryEnabled, recordTelemetry, listTelemetry, telemetryEnabled } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'telemetry.js')).href
)
const { auditLog } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'audit.js')).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// usage
recordUsage({ sessionId: 's1', provider: 'deepseek', model: 'deepseek-chat', usage: { prompt_tokens: 1000, completion_tokens: 500 } })
recordUsage({ sessionId: 's1', provider: 'deepseek', model: 'deepseek-chat', usage: { prompt_tokens: 2000, completion_tokens: 1000 } })
const usage = usageSummary()
check('用量聚合 token', usage.totalInputTokens === 3000 && usage.totalOutputTokens === 1500, JSON.stringify(usage))
check('用量聚合成本', usage.totalCost > 0, JSON.stringify(usage))
check('用量按会话', listUsage({ sessionId: 's1' }).records.length === 2)

// metrics
recordTurn({ sessionId: 's1', provider: 'deepseek', model: 'deepseek-chat', durationMs: 100, tokens: 10, error: false })
recordTurn({ sessionId: 's1', provider: 'deepseek', model: 'deepseek-chat', durationMs: 300, tokens: 20, error: true })
recordError('turn-exception')
const metrics = metricsSnapshot()
check('指标回合数', metrics.turns.total === 2, JSON.stringify(metrics.turns))
check('指标错误率', metrics.turns.errorRate === 0.5, JSON.stringify(metrics.turns))
check('指标错误分类', metrics.errors.some((item) => item.type === 'turn-exception'), JSON.stringify(metrics.errors))

// eval
saveEvalCases([
  { prompt: '1+1=?', expect: '2' },
  { prompt: '说出颜色', expect: '/红|蓝/' },
])
const evalResult = await runEval(async (prompt) => ({ text: prompt.includes('1+1') ? '2' : '红色', tokens: 5 }))
check('评估通过率', evalResult.total === 2 && evalResult.passed === 2, JSON.stringify(evalResult))
check('评估用例列表', listEvalCases().cases.length === 2)

// feedback
recordFeedback({ sessionId: 's1', value: 'up' })
recordFeedback({ sessionId: 's1', value: 'down', comment: '答非所问' })
const feedback = feedbackStats()
check('反馈统计', feedback.total === 2 && feedback.up === 1 && feedback.down === 1 && feedback.withComment === 1, JSON.stringify(feedback))
check('反馈列表', listFeedback().items.length === 2)

// model compare
const compare = await runModelCompare({
  prompt: '你好',
  models: [
    { provider: 'a', model: 'm1' },
    { provider: 'b', model: 'm2' },
  ],
  runner: async (provider, model) => ({ text: `${provider}/${model}`, tokens: 1 }),
})
check('模型对比', compare.results.length === 2 && compare.results[0]?.text === 'a/m1', JSON.stringify(compare))

// crash
recordCrash({ message: 'boom', stack: 'stack', context: { kind: 'test' } })
check('崩溃记录', listCrashes().crashes.some((item) => item.message === 'boom'))

// telemetry
check('埋点默认关闭', telemetryEnabled() === false)
setTelemetryEnabled(true)
recordTelemetry('test-event', { value: 1 })
check('埋点记录', listTelemetry().events.some((item) => item.type === 'test-event'))
setTelemetryEnabled(false)

// audit summary
auditLog.record({ type: 'test.audit', actor: 'user', outcome: 'ok' })
const audit = auditLog.summary()
check('审计摘要', audit.total >= 1 && audit.byType.some((item) => item.type === 'test.audit'), JSON.stringify(audit))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
