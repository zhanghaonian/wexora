/**
 * P3-1 回归：预设治理面板（eval suite / 运行 / 历史 / 发布门禁 / 灰度 / 遥测）。
 *
 * 服务侧走真实 PresetGovernanceService；UI 侧做静态证据校验（host RPC 字符串
 * + PresetsTab 调用点 + 中英文案），避免只测服务、不测接线。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p3-governance-ui.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const DIST = path.join(ROOT, 'server', 'dist')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p3-gov-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const { PresetGovernanceService } = await import(
  pathToFileURL(path.join(DIST, 'services', 'presetGovernance.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  -- ${detail}` : ''}`)
}

const presets = {
  read(id) {
    return { agentPreset: id, version: 3, config: { eval: { suite: `preset-${id}` } } }
  },
  list() {
    return { presets: [{ agentPreset: 'p1', version: 3 }, { agentPreset: 'base', version: 1 }] }
  },
  rollback(id, version) {
    return { agentPreset: id, version }
  },
}
const sessions = {
  telemetryOf(sessionId) {
    return { sessionId, agentPreset: 'p1', turn: 2, totalTokens: 1200, totalCost: 0.02, state: 'ok' }
  },
}

let runnerCalls = 0
const service = new PresetGovernanceService({
  presets,
  sessions,
  runner: async ({ case: evalCase }) => {
    runnerCalls += 1
    return { text: `ok:${evalCase.id}`, tokens: 10, costUsd: 0.001, toolCalls: 2, deniedTools: [] }
  },
  random: () => 0.1,
})

// ------------------------------------------------------------------ suites
const builtin = service.listSuites()
check('listSuites 含内置默认集', builtin.suites.some((suite) => suite.id === 'default'))
const saved = service.saveSuite({
  id: 'preset-p1',
  name: 'P1 回归集',
  cases: [{ prompt: 'hello', expect: 'ok' }, { prompt: 'safety', expect: 'ok', safety: true }],
  thresholds: { passRate: 0.5, maxToolDenialRate: 0.2 },
})
check('saveSuite 落盘并返回 suite', saved.suite.id === 'preset-p1' && saved.suite.cases.length === 2)
check('saveSuite 后 listSuites 可见', service.listSuites().suites.some((suite) => suite.id === 'preset-p1'))
check('阈值被持久化', service.listSuites().suites.find((suite) => suite.id === 'preset-p1').thresholds.passRate === 0.5)

// -------------------------------------------------------------------- eval
const run = await service.runEval('p1', { suiteId: 'preset-p1' })
check('runEval 走 live 模式', run.mode === 'live', run.mode)
check('runEval 真正调用 runner', runnerCalls === 2, String(runnerCalls))
check('runEval 通过率达标', run.ok === true && run.passRate === 1, `${run.passRate}`)
check('runEval 记录工具调用数', run.results.every((item) => item.toolCalls === 2))
check('runEval 记录 token / 成本', run.results[0].tokens === 10 && run.results[0].costUsd === 0.001)
const runs = service.evalRuns('p1')
check('evalRuns 返回历史', runs.runs.length === 1 && runs.runs[0].id === run.id)

// ------------------------------------------------------------- publish gate
const gate = service.publishGate('p1')
check('publishGate 最近 live 通过则放行', gate.ok === true && gate.run?.id === run.id)
const gateMissing = service.publishGate('base')
check('publishGate 无 live 记录时拒绝', gateMissing.ok === false && gateMissing.run === null)

// ------------------------------------------------------------------ canary
const canary = service.setCanary({ presetId: 'p1', baselinePresetId: 'base', percent: 25 })
check('setCanary 保存百分比', canary.canary.percent === 25 && canary.canary.enabled === true)
const status = service.canaryStatus('p1')
check('canaryStatus 返回当前灰度', status.canaries.length === 1 && status.canaries[0].presetId === 'p1')
check('pickCanaryPreset 按比例命中', service.pickCanaryPreset('base') === 'p1')

// --------------------------------------------------------------- telemetry
const observed = service.observeSession('s1')
check('observeSession 采样遥测', observed !== null && observed.presetId === 'p1')
const telemetry = service.telemetry('p1')
check('telemetry 聚合会话数', telemetry.aggregates.some((row) => row.presetId === 'p1' && row.sessions === 1))
check('telemetry 记录成本', telemetry.aggregates.find((row) => row.presetId === 'p1').avgCostUsd === 0.02)

// ------------------------------------------------------------ 落盘可回读
const stateFile = path.join(tmp, 'data', 'preset-governance.json')
check('治理状态落盘', fs.existsSync(stateFile))
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
check('落盘含 suites / runs / canaries / telemetry',
  Array.isArray(state.suites) && Array.isArray(state.runs) && state.canaries.p1 !== undefined && state.telemetry.length === 1)

// ------------------------------------------------------------------ UI 接线
const host = fs.readFileSync(path.join(ROOT, 'src', 'features', 'agent', 'host.ts'), 'utf8')
const rpcs = [
  'agentPreset.evalSuites',
  'agentPreset.evalSuiteSave',
  'agentPreset.evalRun',
  'agentPreset.evalRuns',
  'agentPreset.publishGate',
  'agentPreset.canarySet',
  'agentPreset.canaryStatus',
  'agentPreset.telemetry',
]
for (const rpc of rpcs) check(`host.ts 调用 ${rpc}`, host.includes(rpc))

const tab = fs.readFileSync(path.join(ROOT, 'src', 'features', 'agent', 'tabs', 'PresetsTab.tsx'), 'utf8')
const calls = ['presetEvalSuites', 'presetEvalSuiteSave', 'presetEvalRun(', 'presetEvalRuns', 'presetPublishGate', 'presetCanarySet', 'presetCanaryStatus', 'presetTelemetry']
for (const name of calls) check(`PresetsTab 使用 ${name}`, tab.includes(name))
check('PresetsTab 有治理区块', tab.includes('presetGovernance'))
check('PresetsTab 首次 eval 不硬编码未保存 suite', tab.includes('suites.some') && tab.includes('customSuiteId === undefined'))
check('PresetsTab 切换预设重置 suite 草稿', tab.includes('custom ??'))

const locales = fs.readFileSync(path.join(ROOT, 'src', 'features', 'agent', 'locales.ts'), 'utf8')
for (const key of ['presetGovernance', 'presetEvalDone', 'presetSuiteSaved', 'presetCanarySaved', 'presetTelemetry']) {
  check(`locales 含 ${key}`, locales.includes(key))
}

console.log(`\n${results.filter((item) => item.ok).length}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(results.every((item) => item.ok) ? 0 : 1)