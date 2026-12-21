/**
 * 执行面单元验证：不连真实 LLM，用脚本化 executor 验证工具循环、技能注入、
 * 表达式求值与工作流引擎。
 *
 * 用法：node server/scripts/test-loop.mjs
 */
import assert from 'node:assert/strict'
import { SessionService } from '../dist/services/sessions.js'
import { SkillService } from '../dist/services/skills.js'
import { ToolRegistry } from '../dist/tools/registry.js'
import { McpService } from '../dist/services/mcp.js'
import { JobService } from '../dist/services/jobs.js'
import { WorkflowService } from '../dist/services/workflows.js'
import { evaluateCondition, interpolate, interpolateDeep } from '../dist/workflow/expr.js'
import { parseWorkflow, nodeLayers } from '../dist/workflow/artifacts.js'

process.env.WEXORA_SERVER_DATA = `${process.cwd()}/.tmp-test-data`

let passed = 0
const test = (name, fn) => {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`PASS  ${name}`)
    })
    .catch((error) => {
      console.log(`FAIL  ${name}  — ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}

// ---- 表达式 ----
await test('表达式：比较 / 逻辑 / 方法', async () => {
  assert.equal(evaluateCondition('inputs.mode == "a"', { inputs: { mode: 'a' } }), true)
  assert.equal(evaluateCondition('inputs.n > 2 and inputs.n < 10', { inputs: { n: 5 } }), true)
  assert.equal(evaluateCondition('inputs.title.lower().startswith("报")', { inputs: { title: '周报' } }), false)
  assert.equal(evaluateCondition('len(inputs.items) >= 2', { inputs: { items: [1, 2, 3] } }), true)
  assert.equal(evaluateCondition('inputs.missing', { inputs: {} }), null)
})

await test('插值：{{ }} 深度替换', async () => {
  assert.equal(interpolate('你好 {{inputs.name}}', { inputs: { name: '世界' } }), '你好 世界')
  const deep = interpolateDeep({ a: '{{inputs.x}}', b: ['{{inputs.y}}'] }, { inputs: { x: 1, y: 2 } })
  assert.deepEqual(deep, { a: '1', b: ['2'] })
})

// ---- 工作流分层与分支 ----
await test('工作流：分层与 branch 控制流', async () => {
  const spec = {
    id: 't',
    name: 't',
    nodes: [
      { id: 'pick', type: 'branch', cases: [{ when: 'inputs.go == "a"', next: 'a' }], default_next: 'b' },
      { id: 'a', type: 'present', sources: ['pick'], depends_on: ['pick'] },
      { id: 'b', type: 'present', sources: ['pick'], depends_on: ['pick'] },
    ],
  }
  const parsed = parseWorkflow(spec)
  assert.deepEqual(nodeLayers(parsed.nodes).flat().sort(), ['a', 'b', 'pick'])
  const jobs = new JobService()
  const mcp = new McpService()
  const skills = new SkillService()
  const workflows = new WorkflowService({ tools: { run: async () => ({}) }, llm: { chat: async () => '' } })
  const registry = new ToolRegistry(skills, mcp, jobs, workflows)
  const engineWorkflows = new WorkflowService({
    tools: registry,
    llm: { chat: async () => 'ok' },
    onEvent: () => undefined,
  })
  engineWorkflows.save(spec, true)
  const run = await engineWorkflows.run('t', { go: 'a' })
  assert.equal(run.nodes.a.status, 'finished')
  assert.equal(run.nodes.b.status, 'skipped')
  await mcp.closeAll()
  await jobs.shutdown()
})

// ---- agent 工具循环 ----
await test('会话：LLM 请求工具 → 执行 → 继续', async () => {
  const skills = new SkillService()
  const jobs = new JobService()
  const mcp = new McpService()
  const workflows = new WorkflowService({ tools: { run: async () => ({}) }, llm: { chat: async () => '' } })
  const registry = new ToolRegistry(skills, mcp, jobs, workflows)

  let calls = 0
  const executor = {
    chat: async ({ tools }) => {
      calls += 1
      if (calls === 1) {
        assert.ok(Array.isArray(tools) && tools.length > 0, '第一轮应带工具清单')
        return { text: '', toolCalls: [{ id: 'c1', name: 'job_start', arguments: { command: 'echo loop-ok', name: 'loop' } }] }
      }
      return { text: '完成' }
    },
  }
  const sessions = new SessionService(executor, {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    tools: { run: (name, args) => registry.run(name, args) },
    toolList: () => registry.list(),
  })
  const created = sessions.create({})
  const result = await sessions.prompt(created.sessionId, { content: '起个任务' })
  assert.equal(result.accepted, true)
  assert.equal(calls, 2)
  const history = sessions.history(created.sessionId)
  const types = history.events.map((entry) => entry.event.type)
  assert.ok(types.includes('tool/call'), '应有 tool/call 事件')
  assert.ok(types.includes('tool/result'), '应有 tool/result 事件')
  const jobsAfter = jobs.list(true)
  assert.equal(jobsAfter.jobs.length, 1)
  const job = await jobs.wait(jobsAfter.jobs[0].id, 5000)
  assert.equal(job.status, 'finished')
  assert.equal(jobs.output(job.id).text.trim(), 'loop-ok')
  await mcp.closeAll()
  await jobs.shutdown()
})

// ---- 技能注入 ----
await test('会话：命中技能注入系统提示', async () => {
  const skills = new SkillService()
  skills.create({ name: '周报', triggers: ['周报'], instruction: '按步骤汇总' })
  let seenSystem = ''
  const executor = {
    chat: async ({ messages }) => {
      seenSystem = messages.find((m) => m.role === 'system')?.content ?? ''
      return { text: 'ok' }
    },
  }
  const sessions = new SessionService(executor, {
    skillsPrompt: (text) => skills.buildPrompt(text),
    agentPreset: () => undefined,
    tools: { run: async () => ({}) },
    toolList: () => [],
  })
  const created = sessions.create({})
  await sessions.prompt(created.sessionId, { content: '帮我写周报' })
  assert.ok(seenSystem.includes('周报'), '系统提示应包含命中的技能')
})

console.log(`\n${passed} 项通过${process.exitCode === 1 ? '（有失败）' : ''}`)
process.exit(process.exitCode ?? 0)
