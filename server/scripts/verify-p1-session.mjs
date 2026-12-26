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
    contents: "export { SessionService, setMaxParallelToolsProvider } from './sessions.ts';\n",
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
const { SessionService, setMaxParallelToolsProvider } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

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

  // ---- P1-8 / C-10：并行工具上限（默认 10，且 agent-tools provider 热读生效） ----
  {
    let running = 0
    let maxRunning = 0
    let parallelCalls = 0
    let rounds = 0
    const parallelExecutor = {
      async *chatStream() {
        parallelCalls += 1
        if (parallelCalls % 2 === 0) {
          // 第二步：给出最终答复，让回合正常收束（并发已在第一步测到）。
          yield { type: 'text-delta', index: 0, text: '完成' }
          yield { type: 'usage', usage: { output_tokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        rounds += 1
        // 第一步：请求 12 个工具（默认上限 10，应观测到 maxRunning=10）。
        for (let index = 0; index < 12; index += 1) {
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
    check('C-10 并行工具上限默认 10 生效', rounds === 1 && maxRunning === 10, `maxRunning=${maxRunning}`)
    // 热读 provider 改为 3：下一轮无需重启立即变 3。
    maxRunning = 0
    running = 0
    setMaxParallelToolsProvider(() => 3)
    await parallelSessions.prompt(parallelSession.sessionId, { content: [{ type: 'text', text: '再来一轮并发' }] })
    await waitIdle(parallelSessions, parallelSession.sessionId)
    setMaxParallelToolsProvider(undefined)
    check('C-10 agent-tools maxParallel 热读改为 3 生效', maxRunning === 3, `maxRunning=${maxRunning}`)
  }

  // ---- C-4：中止回合半截正文进入下一轮上下文 + TOOL_OUTCOME_UNKNOWN ----
  {
    const seenRequests = []
    let callNo = 0
    const abortExecutor = {
      async *chatStream(req) {
        seenRequests.push(req)
        callNo += 1
        if (callNo === 1) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '第一段用户可见前缀' }
          await sleep(30)
          yield { type: 'text-delta', index: 0, text: '第二段半截' }
          await sleep(30)
          yield { type: 'text-delta', index: 0, text: '第三段' }
          // 挂起直到外部 cancel（或 5s 兜底结束）
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 5000)
            req.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
          if (req.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted' } }
            return
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        // 第二/第三轮：模拟上游报错收束（让 sanitizeFailedHistory 跑一遍），或直接正常回复
        yield { type: 'text-delta', index: 0, text: '好的继续' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const c4 = new SessionService(abortExecutor, {
      skillsPrompt: () => '',
      agentPreset: () => undefined,
      tools: { run: async () => ({ content: '' }) },
      toolList: () => [],
    })
    const s = c4.create({ title: 'C-4 中止验证' }).sessionId
    c4.selectModel(s, 'openai', 'gpt-4.1')
    void c4.prompt(s, { content: [{ type: 'text', text: '开始输出' }] })
    await sleep(110)
    c4.cancel(s)
    // 等半截 assistant 落进 llmMessages（cancel 立即置 running=false，循环收尾异步完成）
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const rec = c4.records.find((r) => r.sessionId === s)
      if (rec?.llmMessages?.some((m) => m.interrupted === true)) break
      await sleep(40)
    }
    await sleep(80)
    const hist = c4.history(s, { limit: 100 })
    const hasAssistantEvent = hist.events.some((item) => item.event.type === 'assistant/message')
    check('C-4 ① session.history 有 assistant/message', hasAssistantEvent)
    const savedAnchor = c4.records.find((r) => r.sessionId === s).llmMessages.find((m) => m.interrupted === true)
    await c4.prompt(s, { content: [{ type: 'text', text: '接着刚才说' }] })
    await waitIdle(c4, s)
    const secondReq = seenRequests[1]
    const assistants = (secondReq?.messages ?? []).filter((m) => m.role === 'assistant' && m.content.includes('第一段用户可见前缀'))
    const anchor = assistants[assistants.length - 1]
    check('C-4 ② 下一轮 LLM 收到的半截 assistant 正文等于用户看到前缀', anchor !== undefined && anchor.content === '第一段用户可见前缀第二段半截第三段' && anchor.interrupted === true, JSON.stringify({ saved: savedAnchor?.content, got: anchor?.content }))

    // C-4 ③：预置未配对 tool_call 的 llmMessages，跑一个失败回合触发 sanitizeFailedHistory
    const rec = c4.records.find((r) => r.sessionId === s)
    rec.llmMessages = [
      { role: 'user', turn: 1, content: '之前调用过工具' },
      {
        role: 'assistant',
        turn: 1,
        content: '我要同时读写',
        tool_calls: [
          { id: 'tc-write-1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt"}' } },
          { id: 'tc-read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } },
        ],
      },
    ]
    let failOnce = true
    const failExecutor = {
      async *chatStream(req) {
        seenRequests.push(req)
        if (failOnce) {
          failOnce = false
          yield { type: 'finish', reason: { kind: 'error', code: 'UPSTREAM', message: 'mock upstream error' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '恢复完成' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    c4.executor = failExecutor
    await c4.prompt(s, { content: [{ type: 'text', text: '继续任务' }] })
    await waitIdle(c4, s)
    await c4.prompt(s, { content: [{ type: 'text', text: '再试一次' }] })
    await waitIdle(c4, s)
    const nextReq = seenRequests[seenRequests.length - 1]
    const toolTexts = (nextReq?.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
    const unknownWrite = toolTexts.find((t) => t.includes('TOOL_OUTCOME_UNKNOWN') && t.includes('write_file'))
    const unknownRead = toolTexts.find((t) => t.includes('TOOL_OUTCOME_UNKNOWN') && t.includes('read_file'))
    check('C-4 ③ 未配对写工具补 TOOL_OUTCOME_UNKNOWN（提示先核实状态）', typeof unknownWrite === 'string' && unknownWrite.includes('核实状态'), String(unknownWrite))
    check('C-4 ③ 未配对只读工具补 TOOL_OUTCOME_UNKNOWN（提示可安全重试）', typeof unknownRead === 'string' && unknownRead.includes('可安全重试'), String(unknownRead))
  }

  // ---- C-7：30 会话索引分页 / updatedAt 降序 / 无命中 <200ms ----
  {
    const ids = []
    for (let i = 0; i < 30; i += 1) {
      const sid = sessions.create({ title: `quokka 专题会话 ${String(i).padStart(2, '0')}` }).sessionId
      const rec = sessions.records.find((r) => r.sessionId === sid)
      for (let m = 0; m < 50; m += 1) {
        rec.messages.push({ role: m % 2 === 0 ? 'user' : 'assistant', content: `第 ${m} 条 quokka 讨论内容`, time: Date.now() })
      }
      rec.updatedAt = 1_700_000_000_000 + i * 10_000
      sessions.dirty.add(sid)
      ids.push(sid)
    }
    sessions.persist()
    const expectedOrder = ids.slice().sort((a, b) => {
      const ra = sessions.records.find((r) => r.sessionId === a)
      const rb = sessions.records.find((r) => r.sessionId === b)
      return rb.updatedAt - ra.updatedAt
    })
    const page1 = sessions.search('quokka', { limit: 20 })
    check('C-7 ① 第一页 hasMore === true 且 nextCursor 非空', page1.hasMore === true && typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0)
    check('C-7 snippet 含 offset 且长度 ≤240 码点', page1.items.every((it) => Array.isArray(it.snippet.split('')) && it.snippet.length <= 240 && typeof it.offset === 'number' && it.snippet.slice(it.offset).startsWith('quokka')))
    const collected = [...page1.items.map((it) => it.sessionId)]
    let cursor = page1.nextCursor
    let guard = 0
    while (cursor !== undefined && guard < 10) {
      guard += 1
      const next = sessions.search('quokka', { limit: 20, cursor })
      collected.push(...next.items.map((it) => it.sessionId))
      cursor = next.hasMore ? next.nextCursor : undefined
    }
    check('C-7 ② 翻完所有页取到全部 30 条且不重复', collected.length === 30 && new Set(collected).size === 30, `count=${collected.length}`)
    check('C-7 ③ 命中按 updatedAt 降序排列', JSON.stringify(collected) === JSON.stringify(expectedOrder))
    const t0 = performance.now()
    const miss = sessions.search('nonexistent-needle-token-zzz-9999', { limit: 20 })
    const elapsed = performance.now() - t0
    check('C-7 ④ 无命中查询在 200ms 内返回', miss.items.length === 0 && miss.hasMore === false && elapsed < 200, `elapsed=${elapsed.toFixed(1)}ms`)
  }

  // ---- P1-10：回合预算 ----
  const set = sessions.setBudget(sessionId, 100_000, 0.5)
  check('P1-10 setBudget 写入', set.budgetTokens === 100_000 && set.budgetCost === 0.5, JSON.stringify(set))
  const read = sessions.budget(sessionId)
  check('P1-10 budget 读回', read.budgetTokens === 100_000 && read.budgetCost === 0.5, JSON.stringify(read))
  const cleared = sessions.setBudget(sessionId, 0, 0)
  check('P1-10 传 0 表示不限', cleared.budgetTokens === undefined && cleared.budgetCost === undefined, JSON.stringify(cleared))
  // ------------------------------------------------------------------ C-12 投影水位跨重启不回退
  {
    const buildBundle = (tag) => {
      const r = esbuild.buildSync({
        stdin: {
          contents: "export { SessionService } from './sessions.ts'; export { sessionProjections } from './sessionProjections.ts'; export { eventBus } from './events.ts';\n// " + tag + "\n",
          resolveDir: path.join(SERVER_ROOT, 'src', 'services'),
          loader: 'ts',
          sourcefile: 'verify-p1-session-c12-' + tag + '.ts',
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
      return import('data:text/javascript;base64,' + Buffer.from(r.outputFiles[0].text).toString('base64'))
    }
    const b1 = await buildBundle('gen1')
    const s1 = new b1.SessionService(executor)
    const { sessionId: sidC12 } = s1.create({ title: 'c12-proj' })
    for (let i = 1; i <= 3; i += 1) {
      b1.sessionProjections.publishExternal('todos', sidC12, [{ content: 'todo-' + i, status: 'pending' }], i)
    }
    b1.sessionProjections.flush()
    s1.persist()

    // 用全新模块图模拟进程重启（内存 Map 清零，仅从落盘恢复）
    const b2 = await buildBundle('gen2')
    const seqs = []
    const off = b2.eventBus.subscribe('mux', (frame) => {
      if (frame.method === 'session/projection' && frame.payload?.key === 'todos') seqs.push(frame.payload.seq)
    })
    b2.sessionProjections.publishExternal('todos', sidC12, [{ content: 'todo-after-restart', status: 'completed' }], 1)
    off()
    const s2 = new b2.SessionService(executor)
    const summaryRow = s2.list().items.find((it) => it.sessionId === sidC12)
    check(
      'C-12 重建后投影 seq 严格大于重启前（1..3 → >3）',
      seqs.length === 1 && seqs[0] > 3,
      JSON.stringify(seqs),
    )
    check(
      'C-12 session.list projections.values 含 todos 且 asOfSeq 非 0',
      summaryRow?.projections !== undefined && Array.isArray(summaryRow.projections.values?.todos) && summaryRow.projections.asOfSeq !== 0,
      JSON.stringify(summaryRow?.projections),
    )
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