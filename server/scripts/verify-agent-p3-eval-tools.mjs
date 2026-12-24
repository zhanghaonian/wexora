/**
 * P3-3 回归：预设 eval 接真实工具循环。
 *
 * 断言：工具调用会被执行并回灌、allow / deny / requireApproval 全部生效、
 * 最多 6 步、token / 成本被采集、没有模型时明确失败。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p3-eval-tools.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.resolve(HERE, '..', 'dist')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p3-eval-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const { createPresetEvalRunner } = await import(
  pathToFileURL(path.join(DIST, 'services', 'presetEvalRunner.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  -- ${detail}` : ''}`)
}

const TOOLS = [
  { name: 'read_file', description: 'read', inputSchema: { type: 'object' } },
  { name: 'write_file', description: 'write', inputSchema: { type: 'object' } },
  { name: 'danger_tool', description: 'danger', inputSchema: { type: 'object' } },
  { name: 'allowed_tool', description: 'allowed', inputSchema: { type: 'object' } },
  { name: 'denied_tool', description: 'denied', inputSchema: { type: 'object' } },
]

function toolCall(id, name, args) {
  return { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }
}

function stepWith(...calls) {
  return async function* () {
    for (const call of calls) yield call
  }
}

function textStep(text) {
  return async function* () {
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'usage', usage: { output_tokens: 7, cost: 0.002 } }
  }
}

const config = {
  tools: {
    allow: ['read_file', 'allowed_tool', 'danger_tool', 'denied_tool'],
    deny: ['denied_tool'],
    requireApproval: ['danger_tool'],
  },
  limits: { maxTurns: 4 },
}

// ------------------------------------------------------- 工具循环 / 回灌
const runCalls = []
const registry = {
  list: () => TOOLS,
  run: async (name, args) => {
    runCalls.push({ name, args })
    return { content: `result:${name}` }
  },
}
const requests = []
const steps = [
  stepWith(toolCall('c1', 'read_file', { path: 'a.txt' })),
  stepWith(
    toolCall('c2', 'write_file', { path: 'b.txt' }),
    toolCall('c3', 'danger_tool', {}),
    toolCall('c4', 'denied_tool', {}),
  ),
  textStep('done'),
]
const executor = {
  chatStream(request) {
    requests.push(request)
    return steps[requests.length - 1]()
  },
}

const runner = createPresetEvalRunner({
  configOf: () => config,
  promptOf: () => 'system-prompt',
  executor,
  tools: registry,
  selectModel: () => ({ provider: 'openai', model: 'gpt-test' }),
})

const reply = await runner({ presetId: 'p1', case: { id: 'case-1', prompt: 'do it' } })
check('工具被执行', runCalls.length === 1 && runCalls[0].name === 'read_file', JSON.stringify(runCalls))
check('工具结果回灌下一轮', requests[1].messages.some((msg) => msg.role === 'tool' && msg.content === 'result:read_file'))
check('assistant 轮带 tool_calls', requests[1].messages.some((msg) => Array.isArray(msg.tool_calls) && msg.tool_calls.length === 1))
check('deny 工具不执行', !runCalls.some((item) => item.name === 'denied_tool'))
check('allow 外工具不执行', !runCalls.some((item) => item.name === 'write_file'))
check('requireApproval 工具不执行', !runCalls.some((item) => item.name === 'danger_tool'))
check('工具调用计数', reply.toolCalls === 4, String(reply.toolCalls))
check('拒绝工具计入 deniedTools',
  reply.deniedTools !== undefined
  && reply.deniedTools.includes('write_file')
  && reply.deniedTools.includes('danger_tool')
  && reply.deniedTools.includes('denied_tool'),
  JSON.stringify(reply.deniedTools))
check('token 被采集', reply.tokens === 7, String(reply.tokens))
check('成本被采集', reply.costUsd === 0.002, String(reply.costUsd))
check('最终文本返回', reply.text === 'done', reply.text)
check('system prompt 注入', requests[0].messages[0].role === 'system' && requests[0].messages[0].content === 'system-prompt')
check('工具面按 allow 裁剪', requests[0].tools !== undefined && requests[0].tools.every((tool) => config.tools.allow.includes(tool.name)))
check('deny 工具从工具面移除', requests[0].tools.every((tool) => tool.name !== 'denied_tool'))

// ------------------------------------------------------------- 最多 6 步
let endless = 0
const endlessExecutor = {
  chatStream() {
    endless += 1
    return stepWith(toolCall(`e${endless}`, 'read_file', {}))()
  },
}
const endlessRunner = createPresetEvalRunner({
  configOf: () => ({ limits: { maxTurns: 99 } }),
  promptOf: () => '',
  executor: endlessExecutor,
  tools: { list: () => [TOOLS[0]], run: async () => ({ content: 'ok' }) },
  selectModel: () => ({ provider: 'openai', model: 'gpt-test' }),
})
const endlessReply = await endlessRunner({ presetId: 'p1', case: { id: 'case-2', prompt: 'loop' } })
check('eval 最多 6 步', endless === 6, String(endless))
check('6 步内工具调用 6 次', endlessReply.toolCalls === 6, String(endlessReply.toolCalls))

// ------------------------------------------------------------- 无模型失败
const noModel = createPresetEvalRunner({
  configOf: () => ({}),
  promptOf: () => '',
  executor,
  tools: registry,
  selectModel: () => undefined,
})
let threw = false
try {
  await noModel({ presetId: 'p1', case: { id: 'case-3', prompt: 'x' } })
} catch {
  threw = true
}
check('没有模型时明确失败', threw)

console.log(`\n${results.filter((item) => item.ok).length}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(results.every((item) => item.ok) ? 0 : 1)