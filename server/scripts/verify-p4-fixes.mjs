/**
 * P4 修复回归：子代理重试清理、工作流 subworkflow 继承父 runId。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p4-fixes.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p4-fixes-'))
process.env.WEXORA_SERVER_DATA = dataDir
fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true })

const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { SubagentService } = await import(moduleURL('dist/services/subagents.js'))
const { WorkflowEngine } = await import(moduleURL('dist/workflow/engine.js'))

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

function enhancements() {
  return {
    toolList: () => [],
    agentPreset: () => undefined,
    skillsPrompt: () => '',
    memoryPrompt: () => '',
    botPrompt: () => '',
    routeSelection: ({ primary }) => primary,
    tools: { run: async () => ({ content: 'ok', isError: false }) },
  }
}

// ------------------------------------------------- 重试清理孤儿会话（P4-C）

{
  let calls = 0
  const service = new SessionService(
    {
      async *chatStream() {
        calls += 1
        if (calls === 1) {
          // 第一次挂住，触发超时（throw），走重试。
          await new Promise((resolve) => setTimeout(resolve, 2_000))
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '第二次成功' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '第二次成功' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    enhancements(),
  )
  const { sessionId: parent } = service.create({ title: 'retry-parent' })
  const subagents = new SubagentService(service)
  const result = await subagents.runAndWait(parent, '会失败一次的任务', {
    selection: { provider: 'test', model: 'test' },
    retry: 1,
    timeoutMs: 200,
  })
  check('重试后成功', result.status === 'done' && result.text.includes('第二次成功'), `status=${result.status}`)
  const entries = subagents.list(parent).entries
  check('重试清理孤儿子会话', entries.length === 1, `entries=${entries.length}`)
  subagents.dispose()
}

// ------------------------------------------------- subworkflow 继承父 runId（P4-B）

{
  const seen = []
  const engine = new WorkflowEngine({
    tools: { run: async () => ({ content: '' }) },
    llm: { chat: async () => '' },
    runSubworkflow: async ({ runId, id }) => {
      seen.push({ runId, id })
      return { runId: 'child-run', status: 'finished', outputs: {} }
    },
  })
  const spec = {
    id: 'p4-subworkflow',
    name: 'subworkflow',
    version: '1',
    description: '',
    tags: [],
    inputs: [],
    nodes: [
      {
        id: 'n1',
        type: 'subworkflow',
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
        config: { id: 'child-workflow', inputs: {} },
        body: [],
      },
    ],
    outputs: ['n1'],
    source: '',
  }
  const result = await engine.run(spec, {}, 'parent-run')
  check('subworkflow 节点执行成功', result.status === 'finished', `status=${result.status}`)
  check('subworkflow 收到父 runId', seen[0]?.runId === 'parent-run', JSON.stringify(seen[0]))
  check('subworkflow 收到子工作流 id', seen[0]?.id === 'child-workflow', JSON.stringify(seen[0]))
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)