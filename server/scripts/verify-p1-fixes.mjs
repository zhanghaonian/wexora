/**
 * P1 修复回归：默认预设、技能注入、记忆召回、上下文预算、子代理超时、
 * 失败回合续传、todo 跨轮、熔断隔离。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p1-fixes.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p1-fixes-'))
process.env.WEXORA_SERVER_DATA = dataDir
fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true })

const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { SkillService } = await import(moduleURL('dist/services/skills.js'))
const { skillsDirectory } = await import(moduleURL('dist/services/skillDir.js'))
const { MemoryService } = await import(moduleURL('dist/services/memory.js'))
const { estimateMessage } = await import(moduleURL('dist/services/contextBudget.js'))
const { shrinkForFirstTurn } = await import(moduleURL('dist/services/promptBudget.js'))
const { todoService } = await import(moduleURL('dist/services/todos.js'))
const { recordToolOutcome, isCircuitOpen, resetCircuit } = await import(moduleURL('dist/services/toolRetry.js'))
const { WorkflowEngine } = await import(moduleURL('dist/workflow/engine.js'))

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

function textChunk(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ]
}

function enhancements(overrides = {}) {
  return {
    toolList: () => [],
    agentPreset: () => undefined,
    skillsPrompt: () => '',
    memoryPrompt: () => '',
    botPrompt: () => '',
    routeSelection: ({ primary }) => primary,
    tools: { run: async () => ({ content: 'ok', isError: false }) },
    ...overrides,
  }
}

// ------------------------------------------------- 首问技能块收缩（P1-12）

{
  const prompt = [
    '# 可用技能（命中本轮输入）',
    '下面只列摘要；需要完整步骤时调用 skill 工具按名加载正文。',
    '',
    '## 技能：alpha',
    '名称：alpha',
    '说明：第一个技能',
    '触发词：alpha',
    '',
    '## 技能：beta',
    '名称：beta',
    '说明：第二个技能',
    '触发词：beta',
  ].join('\n')
  const shrunk = shrinkForFirstTurn({ skills: prompt, toolNames: ['a', 'b', 'c', 'd'], limit: 1 })
  check('首问收缩保留完整技能块', shrunk.skills.includes('触发词：alpha'), shrunk.skills.slice(0, 80))
  check('首问收缩不混入第二个技能', !shrunk.skills.includes('beta'))
  check('首问收缩工具清单', shrunk.toolNames.length === 1)
}

// ------------------------------------------------- 技能目录（P1-13）

{
  const dir = path.join(skillsDirectory(), 'p1-catalog-skill')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    '---\nname: p1-catalog-skill\ndescription: 目录测试技能\ntriggers: [p1-catalog-trigger]\n---\n\n# 测试\n',
    'utf8',
  )
  const skills = new SkillService()
  const prompt = skills.buildPrompt('完全无关的输入')
  check('无命中时注入技能目录', prompt.includes('p1-catalog-skill'), prompt.slice(0, 100))
  check('目录包含说明', prompt.includes('目录测试技能'))
}

// ------------------------------------------------- 记忆召回（P1-15 / P1-16）

{
  const memory = new MemoryService()
  const fact = memory.remember({
    text: '以后所有回复都用中文',
    scope: 'workspace',
    scopeId: 'ws-p1',
    tags: ['preference'],
    source: 'test',
  })
  const result = memory.retrieve({ text: '今天天气怎么样', workspaceId: 'ws-p1', limit: 10 })
  check('高重要性偏好无关键词也召回', result.facts.some((item) => item.id === fact.id), `facts=${result.facts.length}`)
  check('记忆 token 估算非零', result.tokens > 0, `tokens=${result.tokens}`)
}

// ------------------------------------------------- 上下文预算（P1-17）

{
  const big = 'x'.repeat(40_000)
  const tokens = estimateMessage({
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ content: big }) } }],
  })
  check('tool-call 入参计入 token', tokens > 5_000, `tokens=${tokens}`)
}

// ------------------------------------------------- 累计 token（P1-21）

{
  let call = 0
  const service = new SessionService(
    {
      async *chatStream() {
        call += 1
        for (const chunk of textChunk(`第 ${call} 轮`)) yield chunk
        yield { type: 'usage', usage: { output_tokens: 100 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    enhancements(),
  )
  const { sessionId } = service.create({ title: 'tokens' })
  for (let index = 0; index < 2; index += 1) {
    await service.prompt(sessionId, { content: [{ type: 'text', text: 'hi' }], provider: 'test', model: 'test' })
    const deadline = Date.now() + 5_000
    while (service.record(sessionId).running === true && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  check('tokenUsageOf 返回累计值', service.tokenUsageOf(sessionId) === 200, `tokens=${service.tokenUsageOf(sessionId)}`)
}

// ------------------------------------------------- 失败回合续传（P1-23）

{
  const service = new SessionService(
    {
      async *chatStream() {
        for (const chunk of textChunk('做到一半')) yield chunk
        throw new Error('上游断了')
      },
    },
    enhancements(),
  )
  const { sessionId } = service.create({ title: 'failed-turn' })
  await service.prompt(sessionId, { content: [{ type: 'text', text: '继续做这件事' }], provider: 'test', model: 'test' })
  const deadline = Date.now() + 5_000
  while (service.record(sessionId).running === true && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const history = service.record(sessionId).llmMessages ?? []
  check('失败回合保留用户消息', history.some((message) => message.role === 'user' && message.content.includes('继续做这件事')), `history=${history.length}`)
  check('失败回合保留已收到正文', history.some((message) => message.role === 'assistant' && message.content.includes('做到一半')))
}

// ------------------------------------------------- todo 跨轮（P1-24）

{
  todoService.write('s-p1-todo', [{ content: '第一步', status: 'pending' }])
  todoService.clearOnTurnStart('s-p1-todo')
  const board = todoService.projection('s-p1-todo')
  check('turn/start 后内部看板仍在', board !== null && board.length === 1, JSON.stringify(board))
}

// ------------------------------------------------- 熔断隔离（P1-26）

{
  resetCircuit()
  for (let index = 0; index < 5; index += 1) recordToolOutcome('read_file', true, 'TIMEOUT', 's-a')
  check('会话 A 熔断打开', isCircuitOpen('read_file', 's-a'))
  check('会话 B 不受影响', !isCircuitOpen('read_file', 's-b'))
  resetCircuit()
  for (let index = 0; index < 5; index += 1) recordToolOutcome('read_file', true, 'FILE_NOT_FOUND', 's-c')
  check('确定性错误不计数', !isCircuitOpen('read_file', 's-c'))
  resetCircuit()
}

// ------------------------------------------------- 工作流节点超时中止（P1-22）

{
  let aborted = false
  const engine = new WorkflowEngine({
    tools: { run: async () => ({ content: '' }) },
    llm: { chat: async () => '' },
    nodeTimeoutMs: 100,
    runSubagent: async ({ signal }) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        })
      }),
  })
  const spec = {
    id: 'p1-timeout',
    name: 'timeout',
    version: '1',
    description: '',
    tags: [],
    inputs: [],
    nodes: [
      {
        id: 'n1',
        type: 'subagent',
        title: 'n1',
        tool: '',
        capability: '',
        args: {},
        depends_on: [],
        sources: [],
        optional: false,
        retry: 0,
        retry_delay_ms: 0,
        prompt: '',
        system: '',
        cases: [],
        default_next: '',
        task: '',
        instructions: '',
        tools: [],
        max_turns: 0,
        fork: false,
        options: [],
        on_reject: '',
        default_decision: '',
        timeout_secs: 0,
        filename: '',
        config: { prompt: 'x' },
        body: [],
      },
    ],
    outputs: ['n1'],
    source: '',
  }
  const result = await engine.run(spec, {}, 'run-p1')
  check('工作流节点超时', result.status === 'failed', `status=${result.status}`)
  check('超时后中止子智能体', aborted)
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)