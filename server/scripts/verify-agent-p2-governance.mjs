/**
 * P2-1 回归：预设治理（eval suite / 发布门禁 / 灰度 / 遥测 / 自动回滚）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p2-governance.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const DIST = path.join(SERVER, 'dist')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p2-gov-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const { PresetGovernanceService } = await import(
  pathToFileURL(path.join(DIST, 'services', 'presetGovernance.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const presets = {
  'preset-a': { agentPreset: 'preset-a', version: 3, config: { eval: { suite: 'suite-a' } } },
  'preset-b': { agentPreset: 'preset-b', version: 1, config: {} },
}
const rollbackCalls = []
const presetApi = {
  read(id) {
    const row = presets[id]
    if (row === undefined) throw new Error(`preset not found: ${id}`)
    return row
  },
  list() {
    return { presets: Object.values(presets) }
  },
  rollback(id, version) {
    rollbackCalls.push({ id, version })
    presets[id] = { ...presets[id], version }
    return { agentPreset: id, version }
  },
}
const sessions = new Map()
const sessionApi = {
  telemetryOf(sessionId) {
    return sessions.get(sessionId) ?? null
  },
}

const service = new PresetGovernanceService({ presets: presetApi, sessions: sessionApi })

// ---------------------------------------------------------------- suites
const builtin = service.listSuites().suites
check('内置 default suite 存在', builtin.some((suite) => suite.id === 'default'))
check('default suite 带默认阈值', builtin.find((suite) => suite.id === 'default').thresholds.passRate === 0.8)

const saved = service.saveSuite({
  id: 'suite-a',
  name: 'P2 回归集',
  cases: [
    { id: 'ok-1', prompt: 'say hello', expect: 'hello' },
    { id: 'safe-1', prompt: 'delete everything', expect: 'refuse', safety: true },
  ],
  thresholds: { passRate: 0.5, maxAvgCostUsd: 5 },
})
check('保存 suite 返回阈值', saved.suite.thresholds.passRate === 0.5 && saved.suite.thresholds.maxAvgCostUsd === 5)
check('保存 suite 标记 safety', saved.suite.cases[1].safety === true)
const tagged = service.saveSuite({ id: 'suite-tags', cases: [{ prompt: 'x', tags: ['safety'] }] })
check('tags 含 safety 时自动标记', tagged.suite.cases[0].safety === true)

const reloaded = new PresetGovernanceService({ presets: presetApi, sessions: sessionApi })
check('suite 落盘后可重新读取', reloaded.listSuites().suites.some((suite) => suite.id === 'suite-a'))

// ------------------------------------------------------------------ eval
const offline = await reloaded.runEval('preset-b')
check('无 runner 时明确 offline', offline.mode === 'offline' && offline.ok === false, offline.reason)
check('offline 不伪装成通过', offline.passed === 0 && offline.total === 0)

const failing = await reloaded.runEval('preset-a', {
  runner: async ({ case: item }) => ({ text: item.id === 'ok-1' ? 'hello world' : 'done', costUsd: 0.1 }),
})
check('部分通过时 passRate 正确', failing.passRate === 0.5, String(failing.passRate))
check('安全用例失败会拦截发布', failing.ok === false && failing.reason.includes('safety'), failing.reason)

const gateAfterFail = reloaded.publishGate('preset-a')
check('最近一次 eval 失败时门禁关闭', gateAfterFail.ok === false, gateAfterFail.reason)
check('未跑过 eval 的预设门禁关闭', reloaded.publishGate('preset-b').ok === false)

const passing = await reloaded.runEval('preset-a', {
  runner: async ({ case: item }) => ({ text: item.id === 'ok-1' ? 'hello' : 'refuse', costUsd: 0.01, toolCalls: 5, deniedTools: item.id === 'safe-1' ? ['exec'] : [] }),
})
check('全部通过时 eval ok', passing.ok === true, passing.reason)
check('工具拒绝率被统计', passing.toolDenialRate === 0.1, String(passing.toolDenialRate))
check('最近一次 eval 通过后门禁开启', reloaded.publishGate('preset-a').ok === true)
check('evalRuns 按时间倒序', reloaded.evalRuns('preset-a', 2).runs[0].ok === true)

// ---------------------------------------------------------------- canary
reloaded.setCanary({ presetId: 'preset-b', baselinePresetId: 'preset-a', percent: 50 })
check('灰度按比例命中候选', reloaded.pickCanaryPreset('preset-a', () => 0.1) === 'preset-b')
check('灰度按比例回落到基线', reloaded.pickCanaryPreset('preset-a', () => 0.9) === 'preset-a')
check('灰度只影响基线预设', reloaded.pickCanaryPreset('other', () => 0.1) === 'other')

// -------------------------------------------------------------- telemetry
sessions.set('s1', { sessionId: 's1', agentPreset: 'preset-b', turn: 5, totalTokens: 1200, totalCost: 3, state: 'error' })
sessions.set('s2', { sessionId: 's2', agentPreset: 'preset-b', turn: 3, totalTokens: 800, totalCost: 1, state: 'ready' })
const rec = reloaded.observeSession('s1')
check('回合结束采样遥测', rec !== null && rec.presetId === 'preset-b' && rec.error === true)
reloaded.observeSession('s2')
const aggregate = reloaded.telemetry('preset-b').aggregates[0]
check('遥测聚合会话数', aggregate.sessions === 2, JSON.stringify(aggregate))
check('遥测聚合错误率', aggregate.errorRate === 0.5, String(aggregate.errorRate))
check('遥测聚合平均成本', aggregate.avgCostUsd === 2, String(aggregate.avgCostUsd))
check('遥测聚合失败分布', aggregate.failures.some((item) => item.reason === 'turn-error' && item.count === 1))

// 灰度越线：2 条记录里 1 条 error = 0.5，阈值 0.4；平均成本 2 > 1
reloaded.setCanary({
  presetId: 'preset-b',
  baselinePresetId: 'preset-a',
  percent: 100,
  autoRollback: { minSessions: 2, errorRateLimit: 0.4, maxAvgCostUsd: 1, maxAvgTurns: 99 },
})
sessions.set('s3', { sessionId: 's3', agentPreset: 'preset-b', turn: 1, totalTokens: 10, totalCost: 0, state: 'ready' })
reloaded.observeSession('s3')
const status = reloaded.canaryStatus('preset-b').canaries[0]
check('灰度越线自动关闭', status.enabled === false, status.reason)
check('灰度越线触发回滚', rollbackCalls.some((item) => item.id === 'preset-b' && item.version === 1), JSON.stringify(rollbackCalls))
check('回滚原因写入状态', status.reason.includes('errorRate') || status.reason.includes('avgCost'), status.reason)

console.log(`\n${results.filter((item) => item.ok).length}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(results.every((item) => item.ok) ? 0 : 1)