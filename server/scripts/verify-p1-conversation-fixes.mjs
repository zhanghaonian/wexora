/**
 * 对话渲染 P1 修复后端专项回归（自包含、不依赖真实 LLM、不污染仓库数据目录）。
 *
 * 用法：node server/scripts/verify-p1-conversation-fixes.mjs
 *
 * 覆盖：
 *  1. `/` 斜杠命令 `commands/list`、`commands/execute`（compact / plan / permission / help）官方 `{ args }` wire；
 *  2. `@` 候选 `fileReferences/list`、`sessionReferenceResolver/candidates` 与 prompt 引用内容注入及目录越界防护；
 *  3. 工具 `view` 展示投影（terminal / diff / web / search）随 history 与 mux 下发且通过官方 history schema；
 *  4. 四个官方统计投影（contextPressure / contextBreakdown / tokenUsage / sessionStats）回合末发布；
 *  5. 编辑重发 / 重新生成 / 按 seq 回滚 / 检查点回滚的事件、归档、展示消息与 LLM 上下文一致性；
 *  6. `session/jobs` mux 帧推送与建连基线。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p1-verify-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')
delete process.env.WEXORA_SERVER_TOKEN

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))

const bundleFile = path.join(tmp, 'server-bundle.mjs')
const executorStub = path.join(tmp, 'executor-stub.mjs')
fs.writeFileSync(
  executorStub,
  `export function parseArguments(raw) {
     if (typeof raw === 'object' && raw !== null) return raw
     if (raw === undefined || raw.length === 0) return {}
     try {
       const parsed = JSON.parse(raw)
       return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { _value: parsed }
     } catch { return { _raw: raw } }
   }
   export async function chat() { throw new Error('executor stub: chat not used in P1 session tests') }
   export async function* chatStream() { throw new Error('executor stub: chatStream not used in P1 session tests') }
   export function isContextOverflow(code) { return code === 'context-overflow' }
  `,
  'utf8',
)

const bundleResult = await esbuild.build({
  stdin: {
    contents: [
      "export { SessionService } from './services/sessions.ts'",
      "export { registerAllMethods } from './methods.ts'",
      "export { createServer } from './server.ts'",
      "export { eventBus } from './services/events.ts'",
      "export { JobService } from './services/jobs.ts'",
    ].join('\n'),
    resolveDir: path.join(SERVER_ROOT, 'src'),
    loader: 'ts',
    sourcefile: 'verify-p1-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  outfile: bundleFile,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  plugins: [
    {
      name: 'stub-llm-executor',
      setup(build) {
        build.onResolve({ filter: /llm\/executor\.js$/ }, () => ({ path: executorStub }))
      },
    },
  ],
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(bundleFile).href) },
})
fs.writeFileSync(bundleFile, bundleResult.outputFiles[0].text)

const { SessionService, registerAllMethods, createServer, eventBus, JobService } = await import(
  pathToFileURL(bundleFile).href
)

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load(record) {
      captured = record
    },
  },
}
new Function(fs.readFileSync(path.join(REPO_ROOT, 'node_modules/@deepseek-ai/dsh-client-connection/lib/client.js'), 'utf8'))()
const clientMod = captured.factory(require)
const AbstractApiClient = clientMod.AbstractApiClient

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : ` — ${detail}`}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 12_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(40)
  }
  throw new Error(`等待超时：${label}`)
}

function makeDeferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

// 临时工作区与目录外秘密文件
const workDir = path.join(tmp, 'workspace')
fs.mkdirSync(path.join(workDir, 'src'), { recursive: true })
fs.writeFileSync(path.join(workDir, 'note.txt'), 'NOTE_CONTENT_TOKEN_42\n第二行', 'utf8')
fs.writeFileSync(path.join(workDir, 'src', 'note util.ts'), 'SPACE_TOKEN_99', 'utf8')
fs.writeFileSync(path.join(tmp, 'outside-secret.txt'), 'OUTSIDE_SECRET_TOKEN', 'utf8')

// mock LLM
let mode = 'default'
const seenLastUserContents = []
let holdGate = null

const executor = {
  async *chatStream(request) {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')
    if (typeof lastUser?.content === 'string') seenLastUserContents.push(lastUser.content)

    if (mode === 'tools-p1') {
      const hasToolResult = request.messages.some((m) => m.role === 'tool')
      if (!hasToolResult) {
        const calls = [
          { id: 'tc-cmd', name: 'run_command', arguments: JSON.stringify({ command: 'echo hello' }) },
          { id: 'tc-write', name: 'write_file', arguments: JSON.stringify({ path: 'demo.ts', content: 'new line\n' }) },
          { id: 'tc-edit', name: 'edit_file', arguments: JSON.stringify({ path: 'demo.ts', oldText: 'a', newText: 'b' }) },
          { id: 'tc-web', name: 'web_search', arguments: JSON.stringify({ query: 'wexora' }) },
          { id: 'tc-grep', name: 'search_text', arguments: JSON.stringify({ pattern: 'foo' }) },
        ]
        for (let i = 0; i < calls.length; i += 1) {
          yield { type: 'block-end', index: i, block: { type: 'tool-call', ...calls[i] } }
        }
        yield { type: 'finish', reason: { kind: 'tool-use' } }
        return
      }
    }

    if (mode === 'hold') {
      yield { type: 'text-delta', index: 0, text: '回合开始' }
      if (holdGate !== null) await holdGate.promise
      yield { type: 'finish', reason: { kind: 'aborted' } }
      return
    }

    const reply = `回复(${++replyCounter})`
    yield { type: 'text-delta', index: 0, text: reply }
    yield {
      type: 'usage',
      usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 40 },
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
let replyCounter = 0

const toolDefs = [
  { name: 'run_command', description: '执行命令', parameters: { type: 'object', properties: {} } },
  { name: 'write_file', description: '写文件', parameters: { type: 'object', properties: {} } },
  { name: 'edit_file', description: '改文件', parameters: { type: 'object', properties: {} } },
  { name: 'web_search', description: '搜索', parameters: { type: 'object', properties: {} } },
  { name: 'search_text', description: '文本搜索', parameters: { type: 'object', properties: {} } },
]

const sessions = new SessionService(executor, {
  skillsPrompt: () => '',
  agentPreset: () => undefined,
  toolList: () => toolDefs,
  tools: {
    run: async (_sessionId, name, args) => {
      if (name === 'run_command') {
        return {
          content: 'stdout-text\n',
          output: { command: args.command, cwd: workDir, exit_code: 0, stdout: 'stdout-text\n', stderr: '', timed_out: false, truncated: false },
        }
      }
      if (name === 'write_file' || name === 'edit_file') {
        return {
          content: `已写入 ${args.path}`,
          output: {
            path: args.path,
            diff: '--- before\n+++ after\n@@ -1,2 +1,2 @@\n context-line\n-old-line\n+new-line\n',
          },
        }
      }
      if (name === 'web_search') {
        return {
          content: '找到 1 条结果',
          output: { query: args.query, count: 1, results: [{ title: 'Wexora 官网', url: 'https://example.com/wexora', snippet: '示例摘要' }] },
        }
      }
      if (name === 'search_text') {
        return {
          content: '匹配 2 处',
          output: { pattern: args.pattern, count: 2, truncated: false, results: [{ path: 'a.ts', line: 3, text: 'const foo = 1' }, { path: 'a.ts', line: 9, text: 'foo()' }] },
        }
      }
      return { content: 'ok' }
    },
  },
  summarize: async () => '手动压缩摘要',
})

const settingsStore = new Map()
const settingsMock = {
  value: (ns) => settingsStore.get(ns),
  update: (ns, patch) => {
    const prev = settingsStore.get(ns) ?? {}
    const next = { ...prev, ...patch }
    settingsStore.set(ns, next)
    return next
  },
}
const jobs = new JobService(4)

let server
try {
  const origWarn = console.warn
  console.warn = () => undefined
  try {
    await registerAllMethods({ sessions, jobs, settings: settingsMock })
  } finally {
    console.warn = origWarn
  }

  server = createServer({
    host: '127.0.0.1',
    port: 0,
    muxBaseline: { frames: () => [...sessions.muxBaselineFrames(), ...jobs.sessionJobsFrames()] },
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  globalThis.location = { origin: baseUrl }

  class LocalApiClient extends AbstractApiClient {
    doFetch(url, init) {
      return fetch(String(url), init)
    }
  }
  const client = new LocalApiClient()

  async function rawRpc(method, payload) {
    const rpcId = `t-${Math.random().toString(36).slice(2)}`
    const res = await fetch(`${baseUrl}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
    })
    const body = await res.json()
    return body.result
  }

  // ---- 1. 斜杠命令 ----
  const sCmd = sessions.create({ title: '命令会话', cwd: workDir }).sessionId
  sessions.selectModel(sCmd, 'qwen', 'qwen-max')
  const cmdList = await rawRpc('commands/list', { args: { agentId: sCmd } })
  check(
    '1.1 commands/list 官方 args.agentId 返回含 compact/plan/help 的目录',
    cmdList.ok === true && Array.isArray(cmdList.value) && ['compact', 'plan', 'permission', 'help'].every((n) => cmdList.value.some((c) => c.name === n)),
    JSON.stringify(cmdList),
  )
  const helpExec = await rawRpc('commands/execute', { args: { agentId: sCmd, line: '/help', images: [] } })
  check(
    '1.2 commands/execute /help 返回 commandId + success 文本',
    helpExec.ok === true && typeof helpExec.value?.commandId === 'string' && helpExec.value?.result?.kind === 'success' && helpExec.value.result.text.includes('/compact'),
    JSON.stringify(helpExec),
  )
  await rawRpc('commands/execute', { args: { agentId: sCmd, line: '/permission read-only', images: [] } })
  const permCheck = await rawRpc('commands/execute', { args: { agentId: sCmd, line: '/permission', images: [] } })
  check(
    '1.3 /permission 切换并持久化到 settings session-access-mode',
    permCheck.value?.result?.text?.includes('read-only') && settingsStore.get('session-access-mode')?.modes?.[sCmd] === 'read-only',
    JSON.stringify({ text: permCheck.value?.result?.text, store: settingsStore.get('session-access-mode') }),
  )
  const planOn = await rawRpc('commands/execute', { args: { agentId: sCmd, line: '/plan on', images: [] } })
  check('1.4 /plan on 开启计划模式', planOn.value?.result?.text?.includes('已开启'))

  // ---- 2. @ 候选与引用内容注入 ----
  const refList = await rawRpc('fileReferences/list', { args: { agentId: sCmd, query: 'note' } })
  check(
    '2.1 fileReferences/list 按 query 搜出文件与目录',
    refList.ok === true && refList.value.some((f) => f.path === 'note.txt' && f.kind === 'file') && refList.value.some((f) => f.path.includes('note util')),
    JSON.stringify(refList),
  )
  const dirList = await rawRpc('fileReferences/list', { args: { agentId: sCmd, query: 'src' } })
  check('2.2 fileReferences/list 目录带尾部 / 且 kind=directory', dirList.value?.some((f) => f.path === 'src/' && f.kind === 'directory'))

  const sOther = sessions.create({ title: '另一个会话', cwd: workDir }).sessionId
  sessions.selectModel(sOther, 'qwen', 'qwen-max')
  await sessions.prompt(sOther, { mode: 'queue', content: [{ type: 'text', text: '另一个会话的第一句' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === sOther)?.running, 10_000, 'sOther 首轮结束')
  const cand = await rawRpc('sessionReferenceResolver/candidates', { args: { agentId: sCmd, query: '另一个' } })
  check(
    '2.3 sessionReferenceResolver/candidates 返回可解析 mention',
    cand.ok === true && cand.value.length >= 1 && cand.value[0].sessionId === sOther && cand.value[0].mention.includes('dsh-session:') && cand.value[0].mention.startsWith('@[另一个会话]('),
    JSON.stringify(cand),
  )

  await sessions.prompt(sCmd, {
    mode: 'queue',
    content: [{ type: 'text', text: '参考 @note.txt 和 @"src/note util.ts"，并对比 @../outside-secret.txt 与 ' + cand.value[0].mention }],
  })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === sCmd)?.running, 10_000, 'sCmd 引用回合结束')
  const refPrompt = seenLastUserContents.at(-1) ?? ''
  check(
    '2.4 @文件（含带空格引号路径）正文注入模型上下文',
    refPrompt.includes('NOTE_CONTENT_TOKEN_42') && refPrompt.includes('SPACE_TOKEN_99'),
    refPrompt.slice(-600),
  )
  check('2.5 工作区外 @../ 路径被拒绝不越界读取', !refPrompt.includes('OUTSIDE_SECRET_TOKEN'))
  check('2.6 会话引用注入目标会话历史摘要块', (refPrompt.includes('引用历史会话摘要') || refPrompt.includes('引用会话')) && refPrompt.includes('另一个会话'), refPrompt.slice(-400))

  // ---- 3 & 4. 工具 view 与四个统计投影 ----
  const muxFrames = []
  const unsub = eventBus.subscribe('mux', (frame) => muxFrames.push(frame.payload))

  const sTool = sessions.create({ title: '工具视图会话', cwd: workDir }).sessionId
  sessions.selectModel(sTool, 'qwen', 'qwen-max')
  mode = 'tools-p1'
  await sessions.prompt(sTool, { mode: 'queue', content: [{ type: 'text', text: '跑五个工具' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === sTool)?.running, 15_000, 'sTool 工具回合结束')

  const entries = sessions.history(sTool).events
  const resultEntries = entries.filter((e) => e.event.type === 'tool/result')
  const cmdRes = resultEntries.find((e) => e.event.data?.callName === 'run_command')
  const writeRes = resultEntries.find((e) => e.event.data?.callName === 'write_file')
  const editRes = resultEntries.find((e) => e.event.data?.callName === 'edit_file')
  const webRes = resultEntries.find((e) => e.event.data?.callName === 'web_search')
  const grepRes = resultEntries.find((e) => e.event.data?.callName === 'search_text')

  check(
    '3.1 run_command resultView 为 terminal 且带输出与退出码',
    cmdRes?.view?.for === 'result' && cmdRes.view.view.card === 'terminal' && cmdRes.view.view.exitCode === 0 && cmdRes.view.view.output.includes('stdout-text'),
    JSON.stringify(cmdRes?.view),
  )
  const cmdCall = entries.find((e) => e.event.type === 'tool/call' && e.event.data?.name === 'run_command')
  check('3.2 run_command callView 为 terminal 且 title 为命令原文', cmdCall?.view?.for === 'call' && cmdCall.view.view.card === 'terminal' && cmdCall.view.view.title === 'echo hello')

  const writeDiffs = writeRes?.view?.view?.diffs
  check(
    '3.3 write_file resultView 为 diff 且解析出路径与变更行',
    writeRes?.view?.view?.card === 'diff' && Array.isArray(writeDiffs) && writeDiffs[0]?.path === 'demo.ts' && writeDiffs[0].oldText.includes('old-line') && writeDiffs[0].newText.includes('new-line') && writeDiffs[0].oldText.includes('context-line'),
    JSON.stringify(writeDiffs),
  )
  check('3.4 edit_file 同样产出 diff 卡片视图', editRes?.view?.view?.card === 'diff' && editRes.view.view.diffs.length > 0)
  check(
    '3.5 web_search resultView 为 web/search 且 sources 带 url',
    webRes?.view?.view?.card === 'web' && webRes.view.view.kind === 'search' && webRes.view.view.sources?.[0]?.url === 'https://example.com/wexora',
  )
  check(
    '3.6 search_text resultView 为 search/matches 且按文件分组',
    grepRes?.view?.view?.card === 'search' && grepRes.view.view.shape === 'matches' && grepRes.view.view.files?.[0]?.matches?.length === 2,
  )

  const officialTail = await client.callUnary('session.history', { sessionId: sTool, maxMessages: 20 })
  check(
    '3.7 携带 view 的 history 尾页通过官方 historyEntrySchema 校验',
    officialTail.result.ok === true && officialTail.result.value.events.some((e) => e.view?.view?.card === 'terminal'),
    JSON.stringify(officialTail.result.ok ? 'ok-but-no-view' : officialTail.result),
  )
  const muxToolFrames = muxFrames.filter((f) => f.type === 'session/event' && f.sessionId === sTool && f.view)
  check('3.8 mux session/event 实时帧同步附带 view', muxToolFrames.some((f) => f.view.view?.card === 'terminal') && muxToolFrames.some((f) => f.view.view?.card === 'diff'))

  const projFrames = muxFrames.filter((f) => f.type === 'session/projection' && f.sessionId === sTool)
  const keys = new Set(projFrames.map((f) => f.key))
  const pressure = projFrames.find((f) => f.key === 'contextPressure')?.value
  const breakdown = projFrames.find((f) => f.key === 'contextBreakdown')?.value
  const stats = projFrames.find((f) => f.key === 'sessionStats')?.value
  check(
    '4.1 回合末发布 contextPressure / contextBreakdown / tokenUsage / sessionStats 四投影',
    ['contextPressure', 'contextBreakdown', 'tokenUsage', 'sessionStats'].every((k) => keys.has(k)),
    JSON.stringify([...keys]),
  )
  check(
    '4.2 contextPressure 含 projectedTokens/contextWindow 且 contextBreakdown 三项齐全',
    typeof pressure?.contextWindow === 'number' && pressure.contextWindow > 0 && typeof pressure.projectedTokens === 'number' && typeof breakdown?.systemTokens === 'number' && typeof breakdown?.toolsTokens === 'number' && typeof breakdown?.messageTokens === 'number',
    JSON.stringify({ pressure, breakdown }),
  )
  check(
    '4.3 sessionStats 累计 turns/steps/llmMs/toolMs/decodeTokens 字段',
    typeof stats?.turns === 'number' && stats.turns >= 1 && typeof stats.steps === 'number' && typeof stats.llmMs === 'number' && typeof stats.toolMs === 'number' && stats.decodeTokens >= 30,
    JSON.stringify(stats),
  )
  const sCmdTail = await client.callUnary('session.history', { sessionId: sTool, maxMessages: 5 })
  check(
    '4.4 history 尾页 projections.values 携带统计投影键',
    sCmdTail.result.ok === true && sCmdTail.result.value.projections?.values?.contextPressure !== undefined && sCmdTail.result.value.projections?.values?.sessionStats !== undefined,
  )
  await sessions.prompt(sCmd, { mode: 'queue', content: [{ type: 'text', text: '补充一轮供手动压缩' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === sCmd)?.running, 10_000, 'sCmd 补充回合结束')
  const compactExec = await rawRpc('commands/execute', { args: { agentId: sCmd, line: '/compact', images: [] } })
  check('1.5 /compact 对已有上下文会话执行成功', compactExec.value?.result?.kind === 'success' && compactExec.value.result.text.includes('已压缩上下文'), JSON.stringify(compactExec.value))

  // ---- 5. 编辑重发 / 重新生成 / 回滚一致性 ----
  mode = 'default'
  const sE = sessions.create({ title: '编辑会话', cwd: workDir }).sessionId
  sessions.selectModel(sE, 'qwen', 'qwen-max')
  await sessions.prompt(sE, { mode: 'queue', content: [{ type: 'text', text: '第一问' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === sE)?.running, 10_000, 'E turn1')
  const t1EndSeq = Math.max(...sessions.history(sE).events.filter((e) => e.event.type === 'turn/end').map((e) => e.event.seq))
  await sessions.prompt(sE, { mode: 'queue', content: [{ type: 'text', text: '第二问' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === sE)?.running, 10_000, 'E turn2')
  const user2Event = sessions.history(sE).events.filter((e) => e.event.type === 'user/message').at(-1).event

  sessions.editMessage(sE, '改后的第二问', { messageId: user2Event.data.id })
  await waitFor(() => {
    const items = sessions.history(sE).events.map((e) => e.event)
    const users = items.filter((e) => e.type === 'user/message')
    return users.length === 2 && users[1]?.data?.content?.some((b) => b.text === '改后的第二问') && !sessions.list().items.find((i) => i.sessionId === sE)?.running
  }, 10_000, 'editMessage 完成')

  const afterEditEvents = sessions.history(sE).events.map((e) => e.event)
  const afterEditTexts = afterEditEvents.filter((e) => e.type === 'user/message').map((e) => e.data.content.filter((b) => b.type === 'text').map((b) => b.text).join(''))
  const afterEditShard = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'sessions', `${sE}.json`), 'utf8')).record
  check(
    '5.1 editMessage(messageId) 截断旧提问与回复并替换为新提问',
    afterEditTexts.length === 2 && afterEditTexts[0] === '第一问' && afterEditTexts[1] === '改后的第二问' && !afterEditEvents.some((e) => typeof e.data?.message?.content?.[0]?.text === 'string' && e.data.message.content[0].text.includes('第二问') && e.type === 'assistant/message' && !e.data.message.content[0].text.includes('改后的第二问')),
    JSON.stringify(afterEditTexts),
  )
  check(
    '5.2 editMessage 后事件 seq 严格递增不复用且落盘 llmMessages 不残留被替换的旧上下文',
    afterEditEvents.every((e, i) => i === 0 || e.seq > afterEditEvents[i - 1].seq) && afterEditShard.llmMessages.filter((m) => m.role === 'user').length === 2 && !afterEditShard.llmMessages.some((m) => m.content === '第二问'),
    JSON.stringify({ seqsOk: afterEditEvents.every((e, i) => i === 0 || e.seq > afterEditEvents[i - 1].seq), llm: afterEditShard.llmMessages.map((m) => ({ role: m.role, turn: m.turn, c: String(m.content).slice(0, 30) })) }),
  )

  sessions.regenerate(sE)
  await waitFor(() => {
    const users = sessions.history(sE).events.filter((e) => e.event.type === 'user/message')
    return users.length === 2 && users[1].event.data.content.some((b) => b.text === '改后的第二问') && !sessions.list().items.find((i) => i.sessionId === sE)?.running
  }, 10_000, 'regenerate 完成')
  const afterRegenUsers = sessions.history(sE).events.filter((e) => e.event.type === 'user/message')
  const afterRegenAssistants = sessions.history(sE).events.filter((e) => e.event.type === 'assistant/message')
  check(
    '5.3 regenerate 不重复残留 user 消息（事件与转录一致）',
    afterRegenUsers.length === 2 && afterRegenAssistants.length === 2,
    `users=${afterRegenUsers.length}, assistants=${afterRegenAssistants.length}`,
  )

  const preRbMaxSeq = Math.max(...sessions.history(sE).events.map((e) => e.event.seq))
  const rbRes = sessions.rollbackToMessage(sE, t1EndSeq)
  const afterRbEvents = sessions.history(sE).events.map((e) => e.event)
  const afterRbShard = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'sessions', `${sE}.json`), 'utf8')).record
  const rbMarker = afterRbEvents.find((e) => e.type === 'session/rollback')
  check(
    '5.4 rollbackToMessage 截断后续事件与 llmMessages，seq 单调递增不复用且审计事件落库',
    rbRes.restored === true && afterRbEvents.filter((e) => e.type === 'user/message').length === 1 && rbMarker !== undefined && rbMarker.seq > preRbMaxSeq && afterRbShard.llmMessages.every((m) => m.turn === undefined || m.turn <= 1) && afterRbEvents.every((e, i) => i === 0 || e.seq > afterRbEvents[i - 1].seq),
    JSON.stringify({ preRbMaxSeq, rbMarkerSeq: rbMarker?.seq, tail: afterRbEvents.slice(-3).map((e) => ({ t: e.type, seq: e.seq })) }),
  )
  const rbHist = await client.callUnary('session.history', { sessionId: sE, maxMessages: 20 })
  check('5.5 回滚后重拉 history 通过官方 schema（前端 resync 可干净重建）', rbHist.result.ok === true && rbHist.result.value.events.filter((e) => e.event.type === 'user/message').length === 1)

  // 检查点回滚同步截断事件流
  const cp = sessions.checkpoint(sE)
  await sessions.prompt(sE, { mode: 'queue', content: [{ type: 'text', text: '检查点后的问题' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === sE)?.running, 10_000, 'cp turn')
  sessions.rollback(sE, cp.id)
  const afterCpEvents = sessions.history(sE).events.map((e) => e.event)
  check(
    '5.6 检查点 rollback 同步截断事件流（不再只截 messages）',
    afterCpEvents.filter((e) => e.type === 'user/message').length === 1 && afterCpEvents.some((e) => e.type === 'session/rollback'),
  )

  // 归档后的截断：造一个超 4000 事件的记录验证 archive 同步重写
  const sArch = sessions.create({ title: '归档截断' }).sessionId
  sessions.selectModel(sArch, 'qwen', 'qwen-max')
  const archRecord = sessions.record(sArch)
  for (let i = 0; i < 4100; i += 1) sessions.append(archRecord, 'custom/test', { i })
  sessions.persistNow()
  const allArchBefore = sessions.history(sArch).events.map((e) => e.event.seq)
  sessions.rollbackToMessage(sArch, allArchBefore[100])
  const allArchAfter = sessions.history(sArch).events.map((e) => e.event.seq)
  check(
    '5.7 超 4000 归档会话回滚后归档文件被同步重写无残留旧尾部',
    allArchAfter.length === 102 && allArchAfter[100] === allArchBefore[100] && allArchAfter.at(-1) > allArchBefore.at(-1) && allArchAfter.every((seq, i) => i === 0 || seq > allArchAfter[i - 1]),
    `before=${allArchBefore.length}, after=${allArchAfter.length}, last=${allArchAfter.at(-1)}`,
  )

  // ---- 6. session/jobs ----
  const sJob = sessions.create({ title: '后台任务会话', cwd: workDir }).sessionId
  const jobFrames = []
  const collectJobFrames = (frame) => {
    const f = frame?.payload ?? frame
    if (f?.type === 'session/jobs' && f.sessionId === sJob) jobFrames.push(f)
  }
  const unsubJobs = eventBus.subscribe('mux', collectJobFrames)
  const started = jobs.start('node -e "setTimeout(()=>{},1500)"', process.cwd(), { sessionId: sJob, name: '测试长任务' })
  await waitFor(() => jobFrames.some((f) => f.jobs?.some((j) => j.id === started.id)), 5_000, 'running session/jobs')
  const runningView = jobFrames.at(-1).jobs.find((j) => j.id === started.id)
  check(
    '6.1 后台任务启动推送合法 taskView 的 session/jobs 帧',
    runningView?.status === 'running' && runningView.kind.length > 0 && runningView.label.includes('测试长任务') && Number.isInteger(runningView.startedAt) && runningView.startedAt > 0,
    JSON.stringify(runningView),
  )
  const baselineJobFrames = jobs.sessionJobsFrames()
  check(
    '6.2 建连基线包含运行中后台任务的 session/jobs 快照',
    baselineJobFrames.some((b) => b.method === 'session/jobs' && b.payload.sessionId === sJob && b.payload.jobs.length >= 1),
  )
  jobs.stop(started.id)
  await waitFor(() => jobFrames.length > 0 && jobFrames.at(-1).jobs.length === 0, 5_000, 'stopped empty session/jobs')
  check('6.3 后台任务停止后推送空 jobs 数组让客户端收起页头入口', true)
  await jobs.shutdown()

  // ---- 7. P2 配套后端接口（代码块保存为工作区文件的权限与边界） ----
  const sWrite = sessions.create({ title: '代码保存测试', cwd: workDir }).sessionId
  await rawRpc('session.accessMode.set', { sessionId: sWrite, mode: 'workspace-write' })
  const writeOk = await rawRpc('workspaceFiles.write', { sessionId: sWrite, path: 'generated/hello.py', content: 'print(1)\n' })
  const writtenDisk = fs.existsSync(path.join(workDir, 'generated', 'hello.py'))
    ? fs.readFileSync(path.join(workDir, 'generated', 'hello.py'), 'utf8')
    : ''
  check('7.1 workspaceFiles.write 在工作区内写入成功且落盘内容一致', writeOk.ok === true && writtenDisk === 'print(1)\n', JSON.stringify(writeOk))
  const writeEscape = await rawRpc('workspaceFiles.write', { sessionId: sWrite, path: '../escape-p2.txt', content: 'bad' })
  check('7.2 workspaceFiles.write 拒绝 ../ 越界写入工作区外', writeEscape.ok === false && !fs.existsSync(path.join(tmp, 'escape-p2.txt')))
  await rawRpc('session.accessMode.set', { sessionId: sWrite, mode: 'read-only' })
  const writeReadOnly = await rawRpc('workspaceFiles.write', { sessionId: sWrite, path: 'ro.txt', content: 'no' })
  check('7.3 只读权限档位下 workspaceFiles.write 被拒绝且不产生文件', writeReadOnly.ok === false && !fs.existsSync(path.join(workDir, 'ro.txt')))

  unsub()
  unsubJobs()
} catch (error) {
  check('执行过程无未捕获异常', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  await jobs.shutdown().catch(() => undefined)
  if (server !== undefined) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed.length === 0 ? 0 : 1)
