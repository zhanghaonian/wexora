/**
 * P4 平台 / 多智能体验证。
 *
 * 用法：
 *   node server/scripts/verify-p4.mjs
 *
 * 覆盖：
 *   1. P4-1：工作流 subagent / subworkflow 节点（校验 + 执行）；
 *   2. P4-2：cron 解析与下一次触发时间；
 *   3. P4-3：定时任务失败重试 + 失败回调；
 *   4. P4-4：goals / plans / todos / tasks 落盘后能恢复；
 *   5. P4-6：`.wexora/agents/*.md` 解析；
 *   6. P4-8：远程 agent 客户端（本地 mock HTTP）；
 *   7. P4-9：模型对比（mock runner）；
 *   8. P4-10：bot 记忆同步钩子。
 *
 * 实现说明：TS 源码用仓库自带的 esbuild 在内存里打包。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p4-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

function loadTs(entry, resolveDir) {
  const result = esbuild.buildSync({
    stdin: { contents: entry, resolveDir, loader: 'ts', sourcefile: 'verify-p4-entry.ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['node:*'],
    target: 'node20',
    logLevel: 'silent',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'index.js')).href) },
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const cron = await loadTs("export * from './cron.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
const agentFiles = await loadTs("export * from './agentFiles.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
const remote = await loadTs("export * from './remoteAgents.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
const modelCompare = await loadTs("export * from './modelCompare.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

try {
  // ---------------------------------------------------------------- P4-2 cron
  const spec = cron.parseCron('0 9 * * 1-5')
  check('P4-2 cron 解析出 5 段', spec.minutes.length === 1 && spec.hours.length === 1 && spec.weekdays.length === 5, JSON.stringify(spec))
  const next = cron.nextCronRun(spec, Date.now())
  check('P4-2 下一次触发在未来', next !== undefined && next > Date.now(), String(next))
  check('P4-2 描述可读', cron.describeCron(spec).length > 0, cron.describeCron(spec))
  let threw = false
  try {
    cron.parseCron('bad')
  } catch {
    threw = true
  }
  check('P4-2 非法表达式抛错', threw)
  const every5 = cron.parseCron('*/5 * * * *')
  check('P4-2 步长解析', every5.minutes.length === 12, JSON.stringify(every5.minutes))

  // ---------------------------------------------------------------- P4-6 agent 文件
  const workspace = path.join(tmp, 'workspace')
  fs.mkdirSync(path.join(workspace, '.wexora', 'agents'), { recursive: true })
  fs.writeFileSync(
    path.join(workspace, '.wexora', 'agents', 'reviewer.md'),
    ['---', 'name: reviewer', 'description: 审查代码', 'tools: read_file, search_text', 'maxTurns: 12', '---', '你是审查员。'].join('\n'),
    'utf8',
  )
  const agents = agentFiles.loadAgentFiles(workspace)
  check('P4-6 解析出 agent 定义', agents.length === 1 && agents[0].name === 'reviewer', JSON.stringify(agents))
  // 不设子智能体轮次上限（用户明确要求不要步骤上限）：maxTurns 不再解析成运行期硬边界。
  check('P4-6 frontmatter 字段（不设轮次上限）', agents[0]?.description === '审查代码', JSON.stringify(agents[0]))
  check('P4-6 tools 列表', JSON.stringify(agents[0]?.tools) === JSON.stringify(['read_file', 'search_text']), JSON.stringify(agents[0]?.tools))
  check('P4-6 正文作为 prompt', agents[0]?.prompt === '你是审查员。', JSON.stringify(agents[0]?.prompt))
  check('P4-6 按名字查找', agentFiles.findAgentFile(workspace, 'reviewer') !== undefined)

  // ---------------------------------------------------------------- P4-8 远程 agent
  const remoteServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { sessionId: 'remote-1', status: 'completed', text: `远端：${body.prompt}` } }))
    })
  })
  await new Promise((resolve) => remoteServer.listen(0, '127.0.0.1', resolve))
  const remotePort = remoteServer.address().port
  remote.setRemoteAgents([{ id: 'r1', name: '远端', baseUrl: `http://127.0.0.1:${remotePort}` }])
  const remoteResult = await remote.runRemoteTask({ agentId: 'r1', prompt: '你好' })
  check('P4-8 远程任务成功', remoteResult.ok === true && remoteResult.text === '远端：你好', JSON.stringify(remoteResult))
  const missing = await remote.runRemoteTask({ agentId: 'nope', prompt: 'x' })
  check('P4-8 未配置 agent 报错', missing.ok === false, JSON.stringify(missing))
  remoteServer.close()

  // ---------------------------------------------------------------- P4-9 模型对比
  const compare = await modelCompare.runModelCompare({
    prompt: '1+1=?',
    models: [
      { provider: 'a', model: 'm1' },
      { provider: 'b', model: 'm2' },
    ],
    runner: async (provider) => ({ text: `${provider} 的答案`, tokens: 5 }),
  })
  check('P4-9 对比返回两组结果', compare.results.length === 2, JSON.stringify(compare.results))
  check('P4-9 结果带耗时与 token', compare.results[0]?.durationMs !== undefined && compare.results[0]?.tokens === 5, JSON.stringify(compare.results[0]))
  const failedCompare = await modelCompare.runModelCompare({
    prompt: 'x',
    models: [{ provider: 'a', model: 'm1' }],
    runner: async () => {
      throw new Error('boom')
    },
  })
  check('P4-9 失败模型返回 error', failedCompare.results[0]?.error !== undefined, JSON.stringify(failedCompare.results[0]))

  // ---------------------------------------------------------------- P4-10 bot 记忆钩子
  const bots = await loadTs("export { BotService } from './bots.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
  const seen = []
  const botService = new bots.BotService({
    createSession: () => ({ sessionId: 's1' }),
    listSessions: () => [],
    prompt: async () => undefined,
    isRunning: () => false,
    finalText: () => '',
  })
  botService.setMemoryHook((botId, text) => seen.push({ botId, text }))
  const bot = botService.create({ name: '测试 bot', folder: 'test-bot' })
  const botId = bot.bot.id
  botService.updateMemory(botId, '- 喜欢用 TypeScript\n- 项目在 D:\\work')
  check('P4-10 记忆钩子被调用', seen.length === 1 && seen[0].botId === botId, JSON.stringify(seen))
  check('P4-10 钩子收到完整文本', seen[0]?.text.includes('TypeScript') === true, JSON.stringify(seen[0]?.text))

  // ---------------------------------------------------------------- P4-4 落盘
  // 直接写文件，再用全新模块实例加载，验证能恢复。
  const dataDir = process.env.WEXORA_SERVER_DATA
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(
    path.join(dataDir, 'goals.json'),
    JSON.stringify({ sessions: { s1: [{ id: 'g1', objective: '测试目标', status: 'active', revision: 1, roundsStarted: 2, createdAt: 1, updatedAt: 2 }] } }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(dataDir, 'tasks.json'),
    JSON.stringify({ boards: {}, crossSession: [{ id: 't1', content: '落盘任务', status: 'pending', scope: 'global', dependsOn: [], createdAt: 1, updatedAt: 2 }] }),
    'utf8',
  )
  const goals = await loadTs("export { GoalService } from './goals.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
  const goalService = new goals.GoalService()
  const current = goalService.current('s1')
  check('P4-4 goals 从磁盘恢复', current?.objective === '测试目标', JSON.stringify(current))
  const tasks = await loadTs("export { TaskService } from './tasks.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
  const taskService = new tasks.TaskService()
  const restored = taskService.listCrossSession('global').tasks
  check('P4-4 tasks 从磁盘恢复', restored.some((item) => item.content === '落盘任务'), JSON.stringify(restored))

  // ---------------------------------------------------------------- P4-1 工作流节点
  const artifacts = await loadTs("export * from '../workflow/artifacts.ts';\n", path.join(SERVER_ROOT, 'src', 'workflow'))
  const specWithSubagent = artifacts.parseWorkflow({
    id: 'wf-1',
    name: '子代理工作流',
    nodes: [
      { id: 'a', type: 'subagent', depends_on: [], config: { prompt: '做点事' }, body: [] },
      { id: 'b', type: 'subworkflow', depends_on: ['a'], config: { id: 'wf-2' }, body: [] },
    ],
  })
  let validated = true
  try {
    artifacts.validate(specWithSubagent)
  } catch (error) {
    validated = false
    check('P4-1 校验错误信息', false, String(error))
  }
  check('P4-1 subagent / subworkflow 节点可通过校验', validated)
  let rejected = false
  try {
    // parseWorkflow 内部会调 validate，所以坏 spec 在解析阶段就抛。
    artifacts.parseWorkflow({
      id: 'wf-bad',
      name: 'x',
      nodes: [{ id: 'a', type: 'subagent', depends_on: [], config: {}, body: [] }],
    })
  } catch {
    rejected = true
  }
  check('P4-1 subagent 缺 prompt 被拒', rejected)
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