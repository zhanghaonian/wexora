/**
 * P5 工作流与自动化验证（subagent/subworkflow 节点、checkpoint 恢复、循环上限、
 * secret 插值、调度、触发器、模板、版本回滚）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p5.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p5-'))
process.env.WEXORA_SERVER_DATA = tmp

const { WorkflowEngine } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'workflow', 'engine.js')).href)
const { WorkflowService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'workflows.js')).href)
const { SchedulerService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'scheduler.js')).href)
const { TriggerService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'triggers.js')).href)
const { listWorkflowTemplates, findWorkflowTemplate } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'workflowTemplates.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const tools = {
  async run(name, args) {
    return { output: { tool: name, args }, content: `${name}:${JSON.stringify(args)}` }
  },
}
const llm = {
  async chat(messages) {
    return `llm:${messages.map((message) => message.content).join('|')}`
  },
}

// subagent / subworkflow / foreach / secret / wait
const engine = new WorkflowEngine({
  tools,
  llm,
  secrets: { TOKEN: 'secret-value' },
  runSubagent: async ({ prompt, role }) => `sub:${role ?? ''}:${prompt}`,
  runSubworkflow: async ({ id }) => ({ subworkflow: id }),
  onProgress: () => {},
})
const spec = {
  id: 'p5-test',
  name: 'P5 测试',
  version: '1',
  description: '',
  tags: [],
  inputs: [],
  nodes: [
    { id: 'sub', type: 'subagent', config: { prompt: '任务 A', role: '审查员' }, depends_on: [] },
    { id: 'subflow', type: 'subworkflow', config: { id: 'child' }, depends_on: ['sub'] },
    { id: 'loop', type: 'foreach', config: { items: [1, 2, 3], as_var: 'item' }, body: [{ id: 'echo', type: 'llm', prompt: '{{item}}', system: '' }], depends_on: ['subflow'] },
    { id: 'secret', type: 'llm', prompt: 'token={{secrets.TOKEN}}', system: '', depends_on: ['loop'] },
    { id: 'wait', type: 'wait', config: { seconds: 0 }, depends_on: ['secret'] },
  ],
  outputs: ['secret'],
}
const run = await engine.run(spec, {}, 'run-p5')
check('subagent 节点', JSON.stringify(run.nodes.sub?.output).includes('sub:审查员:任务 A'), JSON.stringify(run.nodes.sub))
check('subworkflow 节点', JSON.stringify(run.nodes.subflow?.output).includes('child'), JSON.stringify(run.nodes.subflow))
check('foreach 节点', Array.isArray(run.nodes.loop?.output) && run.nodes.loop.output.length === 3, JSON.stringify(run.nodes.loop))
check('secret 插值', String(run.outputs.secret).includes('secret-value'), JSON.stringify(run.outputs))
check('wait 节点', run.nodes.wait?.status === 'finished', JSON.stringify(run.nodes.wait))

// 循环上限
const loopSpec = {
  ...spec,
  id: 'p5-loop-limit',
  nodes: [{ id: 'loop', type: 'foreach', config: { items: new Array(1001).fill(1), as_var: 'item' }, body: [], depends_on: [] }],
  outputs: [],
}
const loopRun = await engine.run(loopSpec, {}, 'run-loop')
check('foreach 超过 1000 拒绝', loopRun.status === 'failed', JSON.stringify(loopRun))

// checkpoint 恢复：预置 sub 已完成，subflow 不应重复执行
let subflowCalls = 0
const resumeEngine = new WorkflowEngine({
  tools,
  llm,
  runSubagent: async () => 'sub-again',
  runSubworkflow: async () => {
    subflowCalls += 1
    return { ok: true }
  },
})
const resumeRun = await resumeEngine.run(
  spec,
  {},
  'run-resume',
  undefined,
  { nodes: { sub: { status: 'finished', output: 'sub-done', error: '', attempts: 1 } }, outputs: { sub: 'sub-done' } },
)
check('checkpoint 恢复跳过已完成节点', resumeRun.nodes.sub?.output === 'sub-done' && subflowCalls === 1, JSON.stringify(resumeRun.nodes))

// WorkflowService 版本 / 回滚
const service = new WorkflowService({ tools, llm })
const saved = service.save(
  {
    id: 'p5-version',
    name: '版本测试',
    version: '1',
    description: '',
    tags: [],
    inputs: [],
    nodes: [{ id: 'a', type: 'llm', prompt: 'v1', system: '' }],
    outputs: ['a'],
  },
  true,
)
service.save(
  {
    id: 'p5-version',
    name: '版本测试',
    version: '2',
    description: '',
    tags: [],
    inputs: [],
    nodes: [{ id: 'a', type: 'llm', prompt: 'v2', system: '' }],
    outputs: ['a'],
  },
  true,
)
const history = service.history('p5-version')
check('工作流历史版本', history.history.length >= 1, JSON.stringify(history))
const rolled = service.rollback('p5-version', history.history[0]?.version ?? '1')
check('工作流回滚', JSON.stringify(rolled.workflow).includes('v1'), JSON.stringify(rolled.workflow))
check('模板库', listWorkflowTemplates().length >= 4 && findWorkflowTemplate('daily-report') !== undefined)

// 调度
let scheduled = 0
const scheduler = new SchedulerService({
  async run() {
    scheduled += 1
  },
})
const schedule = scheduler.create({ name: 'p5-schedule', workflowId: 'p5-version', intervalMs: 10_000 })
schedule.nextRunAt = Date.now() - 1
scheduler.schedules = [schedule]
const fired = await scheduler.tick()
check('调度到期触发', fired === 1 && scheduled === 1, `fired=${fired} scheduled=${scheduled}`)

// 触发器
let triggered = 0
const triggers = new TriggerService({
  async run() {
    triggered += 1
  },
})
const trigger = triggers.create({ name: 'p5-webhook', type: 'webhook', workflowId: 'p5-version' })
await triggers.fire(trigger.id)
check('webhook 触发', triggered === 1, `triggered=${triggered}`)

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
