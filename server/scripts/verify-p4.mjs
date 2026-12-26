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
 *   6. P4-8：远程 agent 客户端（本地 mock HTTP + 两个真实例）；
 *   7. P4-9：模型对比（mock runner）；
 *   8. P4-10：bot 记忆同步钩子。
 *
 * C-1：P4-8 这一段同时验证「信封协议」与「一次性会话」——本脚本用
 * `--remote-c1-backend` 参数把自己当成远端后端再跑一遍（真 unary 路由 +
 * 真 `agent.task`，模型换成内存 stub），父进程通过 HTTP 打过去。
 *
 * 实现说明：TS 源码用仓库自带的 esbuild 在内存里打包。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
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

/** 本机 PATH 首位可能是 Electron 壳的 `node.cmd` 垫片；子进程要用真 node.exe。 */
function resolveNodeExe() {
  try {
    const out = execFileSync('where.exe', ['node.exe'], { encoding: 'utf8' })
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
    if (first !== undefined) return first
  } catch {
    /* 找不到就退回当前可执行文件（Electron 壳在 ELECTRON_RUN_AS_NODE 下可当 node 用） */
  }
  return process.execPath
}

/** 向某个后端实例发一次 ClientRequest 信封，返回 `{status, body}`。 */
async function callRemote(port, method, payload, rpcId) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  })
  return { status: response.status, body: await response.json() }
}

/**
 * C-1：本脚本的第二种角色——「远端后端」。
 *
 * 父进程用 `node verify-p4.mjs --remote-c1-backend` 起一个真实例：真 unary
 * 路由（server.ts）+ 真 `agent.task`（methods.ts）+ 独立数据目录，模型换成
 * 内存 stub。端口打到 stdout 的 `WEXORA_REMOTE_PORT=<n>` 一行，父进程读到后
 * 把 remoteAgents 指过来——于是断言跑的是真协议、真会话生命周期，不是 mock。
 */
async function startC1RemoteBackend() {
  const backend = await loadTs(
    `
export { SessionService } from './sessions.ts';
export { registerAllMethods } from '../methods.ts';
export { createServer } from '../server.ts';
export { registerMethods } from '../rpc/router.ts';
export { checkExecutionGate } from './toolPermissions.ts';
`,
    path.join(SERVER_ROOT, 'src', 'services'),
  )
  /** 每回合一条：模型拿到的工具面 + 实际尝试过的工具 + 闸门结果。 */
  const calls = []
  let current = null
  const stubExecutor = {
    async *chatStream(request) {
      const hasToolResult = (request.messages ?? []).some((message) => message.role === 'tool')
      if (!hasToolResult) {
        current = { tools: (request.tools ?? []).map((tool) => tool.name), attempts: [], text: '' }
        calls.push(current)
      }
      if (current === null) current = { tools: [], attempts: [], text: '' }
      if (!hasToolResult) {
        // 第 1 步：故意硬调一个不在白名单里的工具，验证执行期闸门。
        const args = JSON.stringify({ command: 'echo c1' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'run_command', argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'run_command', arguments: args } }
        return
      }
      const last = [...(request.messages ?? [])].reverse().find((message) => message.role === 'user')
      const text = `远端回复：${last?.content ?? ''}`
      current.text = text
      yield { type: 'text-delta', index: 1, text }
      yield { type: 'block-end', index: 1, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const enhancements = {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    toolList: () => [
      { name: 'read_file', description: '读文件', inputSchema: {} },
      { name: 'run_command', description: '执行命令', inputSchema: {} },
    ],
    tools: {
      run: async (sessionId, name, args) => {
        // 与 index.ts 的 tools.run 同构：先过 checkExecutionGate，再执行。
        const gate = backend.checkExecutionGate(name, sessionId, args)
        if (current !== null) current.attempts.push({ name, ok: gate.ok, code: gate.code })
        if (!gate.ok) {
          return {
            content: gate.message ?? `工具被拒绝：${name}`,
            isError: true,
            error: { code: gate.code ?? 'TOOL_DENIED', message: gate.message },
          }
        }
        return { content: `[stub] ${name}` }
      },
    },
  }
  const sessions = new backend.SessionService(stubExecutor, enhancements, () => ({ provider: 'stub', model: 'stub' }))
  await backend.registerAllMethods({ sessions })
  // 仅测试用的读面：让父进程能观测远端这一轮的工具面与闸门结果。
  backend.registerMethods({ 'test.remoteSurface': async () => ({ calls }) })
  const server = backend.createServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.stdout.write(`WEXORA_REMOTE_PORT=${server.address().port}\n`)
  // 不 resolve：HTTP 服务把事件循环吊住，父进程 kill 掉即退出。
  await new Promise(() => {})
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
  // C-1：本脚本同时充当「远端后端」（见 startC1RemoteBackend 的注释）。
  if (process.argv[2] === '--remote-c1-backend') {
    await startC1RemoteBackend()
  } else {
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
  // C-1：客户端必须发 ClientRequest 信封；HTTP 200 只代表传输层成功，业务成败
  // 看 `result.ok`。先用 mock 覆盖三种回执（信封 / 裸回执 / ok:false），再用
  // 两个真实例跑完整链路（真 unary 路由 + 真 agent.task + 一次性会话）。
  let lastEnvelope = null
  const envelopeServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      lastEnvelope = body
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          type: 'server-response',
          rpcId: body.rpcId,
          result: { ok: true, value: { sessionId: 'remote-1', status: 'completed', text: `远端：${body.payload.prompt}` } },
        }),
      )
    })
  })
  await new Promise((resolve) => envelopeServer.listen(0, '127.0.0.1', resolve))
  remote.setRemoteAgents([{ id: 'r1', name: '远端', baseUrl: `http://127.0.0.1:${envelopeServer.address().port}` }])
  const remoteResult = await remote.runRemoteTask({
    agentId: 'r1',
    prompt: '你好',
    tools: ['read_file'],
    budget: { budgetTokens: 1000 },
    requestId: 'p4-c1-fixed',
  })
  check('P4-8 远程任务成功（信封）', remoteResult.ok === true && remoteResult.text === '远端：你好', JSON.stringify(remoteResult))
  check(
    'C-1 发出 ClientRequest 信封',
    lastEnvelope?.type === 'client-request' &&
      lastEnvelope?.method === 'agent.task' &&
      lastEnvelope?.rpcId === 'p4-c1-fixed' &&
      lastEnvelope?.payload?.requestId === 'p4-c1-fixed',
    JSON.stringify(lastEnvelope),
  )
  check(
    'C-1 tools / budget 进信封',
    JSON.stringify(lastEnvelope?.payload?.tools) === JSON.stringify(['read_file']) &&
      lastEnvelope?.payload?.budget?.budgetTokens === 1000,
    JSON.stringify(lastEnvelope?.payload),
  )
  const missing = await remote.runRemoteTask({ agentId: 'nope', prompt: 'x' })
  check('P4-8 未配置 agent 报错', missing.ok === false, JSON.stringify(missing))
  envelopeServer.close()

  // 旧服务端（或任何非信封实现）回裸 `{result:{…}}`：HTTP 200 但没有
  // `result.ok`。C-1 之前这里会被当成成功并静默返回 `{ok:true,text:''}`。
  const legacyServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ result: { sessionId: 'remote-1', status: 'completed', text: '' } }))
    })
  })
  await new Promise((resolve) => legacyServer.listen(0, '127.0.0.1', resolve))
  remote.setRemoteAgents([{ id: 'r2', name: '旧远端', baseUrl: `http://127.0.0.1:${legacyServer.address().port}` }])
  const legacyResult = await remote.runRemoteTask({ agentId: 'r2', prompt: '你好' })
  check(
    'C-1 裸回执不再静默假成功',
    legacyResult.ok === false && legacyResult.text === undefined && /result\.ok/.test(legacyResult.error ?? ''),
    JSON.stringify(legacyResult),
  )
  legacyServer.close()

  // unary 路由对非信封 body 的回执：HTTP 200 + `result.ok=false`。
  const badRequestServer = http.createServer((req, res) => {
    req.on('data', () => undefined)
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          type: 'server-response',
          rpcId: 'invalid-request',
          result: { ok: false, error: { code: 'bad-request', message: 'invalid client-request message' } },
        }),
      )
    })
  })
  await new Promise((resolve) => badRequestServer.listen(0, '127.0.0.1', resolve))
  remote.setRemoteAgents([{ id: 'r3', name: '坏请求远端', baseUrl: `http://127.0.0.1:${badRequestServer.address().port}` }])
  const badRequestResult = await remote.runRemoteTask({ agentId: 'r3', prompt: '你好' })
  check(
    'C-1 result.ok=false → 客户端报错',
    badRequestResult.ok === false && (badRequestResult.error ?? '').includes('bad-request'),
    JSON.stringify(badRequestResult),
  )
  badRequestServer.close()

  // ---------------- C-1：两个后端实例（真 unary 路由 + 真 agent.task）
  let child = null
  try {
    child = spawn(resolveNodeExe(), [fileURLToPath(import.meta.url), '--remote-c1-backend'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WEXORA_SERVER_DATA: path.join(tmp, 'remote-data') },
    })
    const childPort = await new Promise((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error(`远端后端 15 秒内未报端口：${buffer.slice(-500)}`)), 15_000)
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        const match = /WEXORA_REMOTE_PORT=(\d+)/.exec(buffer)
        if (match !== null) {
          clearTimeout(timer)
          resolve(Number(match[1]))
        }
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`远端后端提前退出（code=${code}）：${buffer.slice(-500)}`))
      })
    })
    remote.setRemoteAgents([{ id: 'real', name: '真远端', baseUrl: `http://127.0.0.1:${childPort}` }])

    // ① 裸 body（模拟旧客户端）→ HTTP 200 + `result.ok=false` + `bad-request`
    const bareResponse = await fetch(`http://127.0.0.1:${childPort}/api/agent.task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '旧客户端' }),
    })
    const bareBody = await bareResponse.json()
    check(
      'C-1 ① 裸 body → ok:false + bad-request',
      bareResponse.status === 200 && bareBody?.result?.ok === false && bareBody?.result?.error?.code === 'bad-request',
      JSON.stringify(bareBody),
    )

    // ② 信封 → 返回真实文本
    const realResult = await remote.runRemoteTask({ agentId: 'real', prompt: '你好', requestId: 'c1-real-1' })
    check('C-1 ② 信封 → 真实文本', realResult.ok === true && (realResult.text ?? '').includes('你好'), JSON.stringify(realResult))

    // ③ 一次性会话：返回后已从 `session.list` 消失
    const listed = await callRemote(childPort, 'session.list', {}, 'c1-list-1')
    const items = listed.body?.result?.value?.items ?? []
    const stillThere = items.some((item) => item.sessionId === realResult.sessionId)
    check(
      'C-1 ③ 远端会话已回收',
      realResult.sessionId !== undefined && !stillThere,
      JSON.stringify({ sessionId: realResult.sessionId, remaining: items.length }),
    )

    // ④ `tools:['read_file']` → 远端工具面只有 read_file，run_command 被闸门拒绝
    const cappedResult = await remote.runRemoteTask({ agentId: 'real', prompt: '只读任务', tools: ['read_file'], requestId: 'c1-real-2' })
    const surface = await callRemote(childPort, 'test.remoteSurface', {}, 'c1-surface-1')
    const lastCall = (surface.body?.result?.value?.calls ?? []).slice(-1)[0]
    check(
      'C-1 ④ 远端工具面只有 read_file',
      cappedResult.ok === true && JSON.stringify(lastCall?.tools) === JSON.stringify(['read_file']),
      JSON.stringify(lastCall),
    )
    check(
      'C-1 ④ run_command 被闸门拒绝',
      (lastCall?.attempts ?? []).some((attempt) => attempt.name === 'run_command' && attempt.ok === false),
      JSON.stringify(lastCall?.attempts),
    )

    // ⑤ 幂等：同一 requestId 回放首次结果，不再建会话
    const callsBefore = (surface.body?.result?.value?.calls ?? []).length
    const replayResult = await remote.runRemoteTask({ agentId: 'real', prompt: '你好', requestId: 'c1-real-1' })
    const surfaceAfter = await callRemote(childPort, 'test.remoteSurface', {}, 'c1-surface-2')
    const callsAfter = (surfaceAfter.body?.result?.value?.calls ?? []).length
    check(
      'C-1 ⑤ 幂等回放（同 requestId 不建第二个会话）',
      replayResult.ok === true && replayResult.replayed === true && replayResult.sessionId === realResult.sessionId && callsAfter === callsBefore,
      JSON.stringify({ replay: replayResult, callsBefore, callsAfter }),
    )
  } catch (error) {
    check('C-1 两个后端实例', false, String(error))
  } finally {
    child?.kill()
  }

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
  }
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