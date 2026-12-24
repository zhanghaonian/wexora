/**
 * P1 会话层验证：模型回退可观测、会话树、回合预算。
 *
 * 用法：
 *   node server/scripts/verify-p1-session.mjs
 *
 * 直接实例化 SessionService（executor 用脚本化 mock），不依赖真实 LLM：
 *   1. P1-11：executor 发 `model` chunk 时，assistant/message 的 source
 *      记录实际模型与回退来源；
 *   2. P1-2：`forkAt` 后 `children` / `tree` 能还原父子关系，且分支只继承
 *      分叉点之前的上下文；
 *   3. P1-10：`setBudget` / `budget` 读写回合预算。
 *
 * 实现说明：sessions.ts 是 TypeScript，用仓库自带的 esbuild 在内存里打包。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p1-session-'))
process.env.WEXORA_SERVER_DATA = tmp

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

const result = esbuild.buildSync({
  stdin: {
    contents: "export { SessionService } from './sessions.ts';\n",
    resolveDir: path.join(SERVER_ROOT, 'src', 'services'),
    loader: 'ts',
    sourcefile: 'verify-p1-session-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'index.js')).href) },
})
const { SessionService } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 等会话回到 idle（回合跑完）。 */
async function waitIdle(sessions, sessionId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = sessions.list().items.find((item) => item.sessionId === sessionId)
    if (record === undefined || record.running !== true) return
    await sleep(50)
  }
  throw new Error('等待回合结束超时')
}

try {
  // executor：先发 model chunk（模拟回退），再发正文。
  const executor = {
    async *chatStream() {
      yield { type: 'model', provider: 'backup', model: 'backup-model', fallbackFrom: 'primary/primary-model', reason: 'timeout' }
      yield { type: 'text-delta', index: 0, text: 'mock 回复' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sessions = new SessionService(executor, {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    tools: { run: async () => ({ content: '' }) },
    toolList: () => [],
  })

  // ---- P1-11：模型回退可观测 ----
  const created = sessions.create({ title: 'P1 验证' })
  const sessionId = created.sessionId
  // 会话必须有选中的模型，否则回合在「尚未选择模型」处就结束了。
  sessions.selectModel(sessionId, 'openai', 'gpt-4.1')
  await sessions.prompt(sessionId, { content: [{ type: 'text', text: '你好' }] })
  await waitIdle(sessions, sessionId)
  const history = sessions.history(sessionId)
  const events = (history.events ?? []).map((entry) => entry.event)
  const assistantEvent = events.find((event) => event.type === 'assistant/message')
  const assistant = assistantEvent?.data?.message
  const debug = JSON.stringify({ types: events.map((event) => event.type), source: assistant?.source })
  check('P1-11 assistant 消息记录了实际模型', assistant?.source?.model === 'backup-model', debug)
  check('P1-11 记录了回退来源', assistant?.source?.fallbackFrom === 'primary/primary-model', debug)
  check('P1-11 记录了回退原因', assistant?.source?.reason === 'timeout', debug)

  // ---- P1-2：会话树 ----
  const forked = sessions.forkAt(sessionId, 1)
  const childId = forked.sessionId
  const children = sessions.children(sessionId)
  check('P1-2 children 列出分支', children.some((item) => item.sessionId === childId), JSON.stringify(children))
  const tree = sessions.tree(sessionId)
  check('P1-2 tree 还原父子关系', tree[0]?.children?.some((item) => item.sessionId === childId), JSON.stringify(tree))
  const allTrees = sessions.tree()
  check('P1-2 全量 tree 包含根会话', allTrees.some((item) => item.sessionId === sessionId), JSON.stringify(allTrees.map((item) => item.sessionId)))
  const childHistory = sessions.history(childId)
  check('P1-2 分支继承分叉点之前的上下文', (childHistory.messages ?? []).length <= (history.messages ?? []).length)

  // ---- P1-8：并行工具上限 ----
  // executor 一次请求 8 个 read_file，工具执行器记录最大并发。
  // 默认上限 4，所以最大并发应该是 4（不是 1，也不是 8）。
  {
    let running = 0
    let maxRunning = 0
    let parallelCalls = 0
    const parallelExecutor = {
      async *chatStream() {
        parallelCalls += 1
        if (parallelCalls > 1) {
          // 第二步：给出最终答复，让回合正常收束（并发已在第一步测到）。
          // 没有步数上限后，executor 必须自己结束，否则会一直跑下去。
          yield { type: 'text-delta', index: 0, text: '完成' }
          yield { type: 'usage', usage: { output_tokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        // 第一步：请求 8 个工具。
        for (let index = 0; index < 8; index += 1) {
          yield { type: 'block-start', index: index + 2, blockType: 'tool-call' }
          yield {
            type: 'tool-call-delta',
            index: index + 2,
            id: `call-${index}`,
            name: 'read_file',
            argumentsDelta: JSON.stringify({ path: `f${index}.txt` }),
          }
          yield {
            type: 'block-end',
            index: index + 2,
            block: { type: 'tool-call', id: `call-${index}`, name: 'read_file', arguments: JSON.stringify({ path: `f${index}.txt` }) },
          }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const parallelSessions = new SessionService(parallelExecutor, {
      skillsPrompt: () => '',
      agentPreset: () => undefined,
      tools: {
        run: async () => {
          running += 1
          maxRunning = Math.max(maxRunning, running)
          await sleep(120)
          running -= 1
          return { content: 'ok' }
        },
      },
      toolList: () => [{ name: 'read_file', description: '', inputSchema: { type: 'object' } }],
    })
    const parallelSession = parallelSessions.create({ title: '并发验证' })
    parallelSessions.selectModel(parallelSession.sessionId, 'openai', 'gpt-4.1')
    await parallelSessions.prompt(parallelSession.sessionId, { content: [{ type: 'text', text: '并发' }] })
    await waitIdle(parallelSessions, parallelSession.sessionId)
    check('P1-8 并行工具上限生效（默认 4）', maxRunning === 4, `maxRunning=${maxRunning}`)
  }

  // ---- P1-10：回合预算 ----
  const set = sessions.setBudget(sessionId, 100_000, 0.5)
  check('P1-10 setBudget 写入', set.budgetTokens === 100_000 && set.budgetCost === 0.5, JSON.stringify(set))
  const read = sessions.budget(sessionId)
  check('P1-10 budget 读回', read.budgetTokens === 100_000 && read.budgetCost === 0.5, JSON.stringify(read))
  const cleared = sessions.setBudget(sessionId, 0, 0)
  check('P1-10 传 0 表示不限', cleared.budgetTokens === undefined && cleared.budgetCost === undefined, JSON.stringify(cleared))
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败可忽略 */
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)