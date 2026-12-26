/**
 * 对话渲染 P0 修复回归验证（自包含，不依赖真实 LLM，不改仓库数据目录）。
 *
 * 用法：node server/scripts/verify-p0-conversation-fixes.mjs
 *
 * 覆盖：
 *  1. `session.attachment` 上传/读取契约与 PNG 宽高解析（经官方客户端 schema 解析）；
 *  2. `session.prompt` 内联 base64 图片 + `attachment://` 剥净 + `user/message` 图片块；
 *  3. 运行中排队消息 `session/queue` 帧 `message.id` 非空、图片附件入队不丢、
 *     真实 WS 连接收到 `session/subscribed` + `session/queue` 基线帧；
 *  4. 超长会话（>4000 事件）归档前缀不丢消息，`maxMessages`/`beforeSeq` 分页页内与接缝
 *     seq 严格连续，且页面通过官方 `session.history` schema 校验；
 *  5. `turn-tail` / 分叉：`fork` 保留事件流、`forkAt` 截断事件与转录 messages；
 *     `messageFeedback/list|put|delete` 走真实 HTTP `{ args }` Remote 契约与 CAS 版本控制；
 *  6. 中止回合 `assistant/message.data.interrupted === true` 且半截正文写入 `llmMessages`；
 *  7. 回合内自动 compact 摘要在落盘后保留在 `historySummary`，且不重复塞进 `llmMessages`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p0-verify-'))
process.env.WEXORA_SERVER_DATA = tmp
delete process.env.WEXORA_SERVER_TOKEN

const require = createRequire(import.meta.url)
const esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))

const bundleFile = path.join(tmp, 'server-bundle.mjs')
// 本测试自带 mock executor，不调用真实 llm/executor（同时避免并行任务正在编辑
// executor.ts 的中间态影响会话层验证）。parseArguments 与原实现等价。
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
   export async function chat() { throw new Error('executor stub: chat not used in P0 session tests') }
   export async function* chatStream() { throw new Error('executor stub: chatStream not used in P0 session tests') }
   export function isContextOverflow(code) { return code === 'context-overflow' }
  `,
  'utf8',
)

// outfile 位于 tmp 目录；非字面动态 import 会失败并被 methods.ts 自带 catch 跳过。
const bundleResult = await esbuild.build({
  stdin: {
    contents: [
      "export { SessionService } from './services/sessions.ts'",
      "export { registerAllMethods } from './methods.ts'",
      "export { createServer } from './server.ts'",
      "export { eventBus } from './services/events.ts'",
    ].join('\n'),
    resolveDir: path.join(SERVER_ROOT, 'src'),
    loader: 'ts',
    sourcefile: 'verify-p0-entry.ts',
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

const { SessionService, registerAllMethods, createServer, eventBus } = await import(pathToFileURL(bundleFile).href)

// 装载官方浏览器客户端 bundle，取 AbstractApiClient 做真实返回值 schema 解析。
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

async function waitFor(predicate, timeoutMs = 15_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(40)
  }
  throw new Error(`等待超时：${label}`)
}

function makePng(width, height) {
  // PNG 签名 + IHDR 数据字段（解析器读偏移 16..24），尾部补零凑足最小长度。
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(16)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4, 'ascii')
  ihdr.writeUInt32BE(width, 8)
  ihdr.writeUInt32BE(height, 12)
  return Buffer.concat([head, ihdr, Buffer.alloc(16)])
}

const pngBuf = makePng(2, 3)
const pngBase64 = pngBuf.toString('base64')

// ---------------------------------------------------------------- mock LLM

let mode = 'default'
const seenUserImages = []
let holdGate = null

const executor = {
  async *chatStream(request) {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')
    if (lastUser?.images !== undefined) seenUserImages.push(lastUser.images)

    if (mode === 'compact-tool') {
      const hasToolResult = request.messages.some((m) => m.role === 'tool')
      if (!hasToolResult) {
        for (let i = 1; i <= 8; i += 1) {
          yield {
            type: 'block-end',
            index: i - 1,
            block: { type: 'tool-call', id: `call-${i}`, name: 'ping_tool', arguments: '{}' },
          }
        }
        yield { type: 'finish', reason: { kind: 'tool-use' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: '压缩后完成' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    if (mode === 'abort-chunk') {
      yield { type: 'text-delta', index: 0, text: '已经说了一半' }
      yield { type: 'finish', reason: { kind: 'aborted' } }
      return
    }

    if (mode === 'hold') {
      yield { type: 'text-delta', index: 0, text: '第一回合开始' }
      if (holdGate !== null) await holdGate.promise
      yield { type: 'text-delta', index: 0, text: '第一回合结束' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    // default：单步 1 次 delta + 完整回复；带 chunkCount 时用于撑爆 4000 事件上限。
    if (mode === 'many-chunks') {
      for (let i = 0; i < 1400; i += 1) yield { type: 'text-delta', index: 0, text: 'x' }
      yield { type: 'text-delta', index: 0, text: '最终回复' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    yield { type: 'text-delta', index: 0, text: `mock 回复：${lastUser?.content ?? ''}` }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const summarizeCalls = []
const sessions = new SessionService(executor, {
  skillsPrompt: () => '',
  agentPreset: () => undefined,
  toolList: () => [{ name: 'ping_tool', description: '测试工具', parameters: { type: 'object', properties: {} } }],
  tools: { run: async () => ({ content: 'R'.repeat(24_000) }) },
  summarize: async (_sessionId, messages) => {
    summarizeCalls.push(messages.length)
    return `压缩后的历史摘要（覆盖 ${messages.length} 条）`
  },
})

let server
let baseUrl
let client

try {
  const origWarn = console.warn
  console.warn = () => undefined
  try {
    await registerAllMethods({ sessions }).catch(() => undefined)
  } finally {
    console.warn = origWarn
  }

  server = createServer({
    host: '127.0.0.1',
    port: 0,
    muxBaseline: { frames: () => sessions.muxBaselineFrames() },
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
  globalThis.location = { origin: baseUrl }

  class LocalApiClient extends AbstractApiClient {
    doFetch(url, init) {
      return fetch(String(url), init)
    }
  }
  client = new LocalApiClient()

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

  // ---- 1. session.attachment 上传/读取（官方客户端 schema 校验） ----
  const s1 = sessions.create({ title: '图片会话' }).sessionId
  sessions.selectModel(s1, 'qwen', 'qwen-max')
  const up = await client.callUnary('session.attachment', {
    sessionId: s1,
    name: 'tiny.png',
    mimeType: 'image/png',
    data: `data:image/png;base64,${pngBase64}`,
  })
  check('1.1 session.attachment 上传返回通过官方 schema', up.result.ok === true, JSON.stringify(up.result))
  const attId = up.result.ok ? up.result.value.attachment.attachmentId : ''
  check('1.2 PNG 宽高正确解析为 2x3', up.result.ok && up.result.value.attachment.width === 2 && up.result.value.attachment.height === 3)

  const down = await client.callUnary('session.attachment', { sessionId: s1, attachmentId: attId })
  check(
    '1.3 session.attachment 读分支通过官方 schema 且字节一致',
    down.result.ok === true && down.result.value.data === pngBase64,
    JSON.stringify(down.result),
  )

  // ---- 2. prompt 内联 base64 图片 ----
  await client.callUnary('session.prompt', {
    sessionId: s1,
    mode: 'queue',
    content: [
      { type: 'image', mediaType: 'image/png', data: pngBase64, name: 'paste.png' },
      { type: 'text', text: '看图说话' },
    ],
  })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === s1)?.running, 10_000, 's1 回合结束')
  const userMsgEvent = sessions.history(s1).events.map((e) => e.event).find((e) => e.type === 'user/message')
  const uContent = userMsgEvent?.data?.content ?? []
  const uText = uContent.filter((b) => b.type === 'text').map((b) => b.text).join('')
  const uImg = uContent.find((b) => b.type === 'image')
  check('2.1 用户消息事件含持久 image 引用块', uImg?.attachment?.attachmentId !== undefined, JSON.stringify(uContent))
  check('2.2 用户文本无 attachment:// 残留', uText === '看图说话' && !uText.includes('attachment://'), uText)
  check('2.3 模型收到内联 base64 图片字节', seenUserImages.some((arr) => arr.some((img) => img.data === pngBase64)))
  const inlineAttId = uImg?.attachment?.attachmentId
  if (inlineAttId !== undefined) {
    const histImg = await client.callUnary('session.attachment', { sessionId: s1, attachmentId: inlineAttId })
    check('2.4 内联图片可按 attachmentId 从读接口取回（历史图片可加载）', histImg.result.ok === true)
  }

  // ---- 3. P0-1 队列 message.id、图片入队、WS 基线帧 ----
  const muxFrames = []
  const unsub = eventBus.subscribe('mux', (frame) => muxFrames.push(frame.payload))
  const s2 = sessions.create({ title: '队列会话' }).sessionId
  sessions.selectModel(s2, 'qwen', 'qwen-max')
  mode = 'hold'
  let releaseHold
  holdGate = { promise: new Promise((resolve) => { releaseHold = resolve }) }
  await sessions.prompt(s2, { mode: 'queue', content: [{ type: 'text', text: '第一回合 hold' }] })
  await waitFor(() => sessions.list().items.find((i) => i.sessionId === s2)?.running === true, 5_000, 's2 进入运行')

  await client.callUnary('session.prompt', {
    sessionId: s2,
    mode: 'queue',
    content: [
      { type: 'image', mediaType: 'image/png', data: pngBase64, name: 'q.png' },
      { type: 'text', text: '排队的问题' },
    ],
  })
  const queueFrames = muxFrames.filter((f) => f.type === 'session/queue' && f.sessionId === s2)
  const lastQ = queueFrames.at(-1)
  check('3.1 session/queue 帧存在且 message.id 非空', lastQ?.items?.length === 1 && typeof lastQ.items[0].message.id === 'string' && lastQ.items[0].message.id.length > 0, JSON.stringify(lastQ))
  check('3.2 排队消息保留图片附件（QueueDock 可见图片块）', lastQ?.items?.[0]?.message?.content?.some((b) => b.type === 'image') === true)
  check('3.3 队列快照 placement/id 满足客户端 schema 形状', lastQ?.items?.every((it) => typeof it.id === 'string' && it.id.length > 0 && it.placement === 'queued' && it.message.role === 'user' && it.message.source?.kind === 'user'))

  // 真实 WebSocket 连接验证定向基线帧。
  const wsPayloads = []
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/events.mux`)
  ws.addEventListener('message', (event) => {
    try {
      const parsed = JSON.parse(event.data)
      wsPayloads.push(parsed.payload)
    } catch { /* ignore */ }
  })
  await waitFor(() => wsPayloads.some((p) => p?.type === 'session/queue' && p.sessionId === s2), 5_000, 'WS 收到队列基线')
  ws.close()
  check('3.4 WS 首连收到 session/subscribed 帧', wsPayloads.some((p) => p?.type === 'session/subscribed' && typeof p.lastSeq === 'number'))
  const baselineQ = wsPayloads.find((p) => p?.type === 'session/queue' && p.sessionId === s2)
  check('3.5 WS 基线包含回填的排队消息（刷新不丢队列）', baselineQ?.items?.some((it) => it.message?.id?.length > 0 && it.message?.content?.some((b) => b.text === '排队的问题')))

  mode = 'default'
  releaseHold()
  holdGate = null
  await waitFor(
    () => {
      const r = sessions.list().items.find((i) => i.sessionId === s2)
      const q = sessions.queueView(s2)
      return r?.running === false && q.items.length === 0
    },
    15_000,
    '排队消息派发并执行完毕',
  )
  const s2Users = sessions.history(s2).events.map((e) => e.event).filter((e) => e.type === 'user/message')
  check('3.6 排队消息随后作为独立回合执行并带图入模型', s2Users.some((e) => e.data.content.some((b) => b.text === '排队的问题') && e.data.content.some((b) => b.type === 'image')) && seenUserImages.length >= 2)
  unsub()

  // ---- 4. P0-2 超长会话归档与连续分页 ----
  mode = 'many-chunks'
  const s3 = sessions.create({ title: '长会话' }).sessionId
  sessions.selectModel(s3, 'qwen', 'qwen-max')
  for (let turn = 1; turn <= 4; turn += 1) {
    await sessions.prompt(s3, { mode: 'queue', content: [{ type: 'text', text: `第 ${turn} 问` }] })
    await waitFor(() => !sessions.list().items.find((i) => i.sessionId === s3)?.running, 15_000, `s3 第 ${turn} 回合`)
  }
  const fullS3 = sessions.history(s3)
  const fullSeqs = fullS3.events.map((e) => e.event.seq)
  let contiguousFull = true
  for (let i = 1; i < fullSeqs.length; i += 1) if (fullSeqs[i] !== fullSeqs[i - 1] + 1) contiguousFull = false
  const fullUserTexts = fullS3.events
    .map((e) => e.event)
    .filter((e) => e.type === 'user/message')
    .map((e) => e.data.content.map((b) => b.text ?? '').join(''))
  check('4.1 >4000 事件后全部 4 条用户消息仍完整保留（无丢弃落盘）', [1, 2, 3, 4].every((n) => fullUserTexts.includes(`第 ${n} 问`)), JSON.stringify(fullUserTexts))
  check('4.2 完整事件流（归档+活跃）seq 严格连续无空洞', contiguousFull)

  const tailPage = await client.callUnary('session.history', { sessionId: s3, maxMessages: 3 })
  check('4.3 尾页 maxMessages=3 通过官方 schema 且携带 projections', tailPage.result.ok === true && Array.isArray(tailPage.result.value.projections?.values ? Object.keys(tailPage.result.value.projections.values) : null), JSON.stringify(tailPage.result.ok ? tailPage.result.value.hasMore : tailPage.result))
  const tailAssistantCount = tailPage.result.ok
    ? tailPage.result.value.events.filter((e) => e.event.type === 'assistant/message').length
    : 0
  check(
    '4.4 尾页按消息数窗口化（消息数 ≤ maxMessages 且非全量，消息组不被切断）',
    tailPage.result.ok && tailAssistantCount <= 3 && tailPage.result.value.events.length < fullS3.events.length,
    `assistantCount=${tailAssistantCount}, events=${tailPage.result.ok ? tailPage.result.value.events.length : -1}`,
  )

  // 模拟客户端 doOpen -> 反复 loadOlder 直到 hasMore=false。
  let baseSeq = tailPage.result.value.events[0].event.seq
  let loadOlderOk = true
  let pages = 0
  const seenSeqSet = new Set(tailPage.result.value.events.map((e) => e.event.seq))
  while (pages < 200) {
    pages += 1
    const older = await client.callUnary('session.history', { sessionId: s3, maxMessages: 3, beforeSeq: baseSeq })
    if (!older.result.ok) { loadOlderOk = false; break }
    const list = older.result.value.events.map((e) => e.event)
    if (list.length === 0) {
      if (older.result.value.hasMore) loadOlderOk = false
      break
    }
    const tailSeq = list.at(-1).seq
    if (tailSeq + 1 !== baseSeq) { loadOlderOk = false; break }
    for (let i = 1; i < list.length; i += 1) if (list[i].seq !== list[i - 1].seq + 1) loadOlderOk = false
    for (const ev of list) seenSeqSet.add(ev.seq)
    baseSeq = list[0].seq
    if (!older.result.value.hasMore) break
  }
  const allSeqCovered = seenSeqSet.size === fullSeqs.length && fullSeqs.every((s) => seenSeqSet.has(s))
  check('4.5 逐页 loadOlder 接缝 seq 连续且最终无遗漏覆盖全部事件', loadOlderOk && allSeqCovered, `pages=${pages}, covered=${seenSeqSet.size}/${fullSeqs.length}`)

  // ---- 5. P0-3 分叉与 messageFeedback Remote ----
  const fullFork = await client.callUnary('session.fork', { sessionId: s1 })
  check('5.1 session.fork（侧栏不带 atSeq）通过 schema', fullFork.result.ok === true)
  if (fullFork.result.ok) {
    const forkHist = sessions.history(fullFork.result.value.sessionId)
    check('5.2 侧栏 fork 的分支有完整聊天事件（不再界面空白）', forkHist.events.some((e) => e.event.type === 'user/message'))
  }
  const firstUserSeq = userMsgEvent.seq
  const afterFirstTurnEnd = sessions.history(s1).events.map((e) => e.event).find((e) => e.type === 'turn/end' && e.seq > firstUserSeq)
  if (afterFirstTurnEnd !== undefined) {
    const forked = sessions.forkAt(s1, afterFirstTurnEnd.seq)
    const md = sessions.export(forked.sessionId, 'markdown').text
    check('5.3 forkAt 导出内容包含分叉点前对话', md.includes('看图说话'))
  }

  const assistantEv = sessions.history(s1).events.map((e) => e.event).find((e) => e.type === 'assistant/message')
  const fbMessageId = assistantEv?.data?.message?.id
  const put1 = await rawRpc('messageFeedback/put', { args: [{ sessionId: s1, messageId: fbMessageId, rating: 'positive', note: '不错', ifVersion: null }] })
  check('5.4 messageFeedback/put 经真实 HTTP 成功且业务 ok=true', put1.ok === true && put1.value?.ok === true && typeof put1.value?.value?.version === 'string', JSON.stringify(put1))
  const fbVersion = put1.value?.value?.version
  const putConflict = await rawRpc('messageFeedback/put', { args: [{ sessionId: s1, messageId: fbMessageId, rating: 'negative', ifVersion: null }] })
  check('5.5 messageFeedback CAS 版本冲突返回 version-conflict 与权威项', putConflict.value?.ok === false && putConflict.value?.error?.code === 'version-conflict' && putConflict.value?.error?.current?.version === fbVersion)
  const listFb = await rawRpc('messageFeedback/list', { args: [{ sessionId: s1 }] })
  check('5.6 messageFeedback/list 返回 items', listFb.value?.ok === true && listFb.value?.value?.items?.length === 1)
  const delFb = await rawRpc('messageFeedback/delete', { args: [{ sessionId: s1, messageId: fbMessageId, ifVersion: fbVersion }] })
  const listFb2 = await rawRpc('messageFeedback/list', { args: [{ sessionId: s1 }] })
  check('5.7 messageFeedback/delete 删除后列表为空', delFb.value?.ok === true && listFb2.value?.value?.items?.length === 0)
  const putBlank = await rawRpc('messageFeedback/put', { args: [{ sessionId: s1, messageId: fbMessageId, rating: 'positive', note: '   ', ifVersion: null }] })
  check('5.8 纯空白备注按 note-blank 拒绝（符合官方规则）', putBlank.value?.ok === false && putBlank.value?.error?.code === 'note-blank')

  // 官方 dsh-api-gateway 发送的是 `{ args: { request: {...} } }` 对象而非位置数组。
  const putObj = await rawRpc('messageFeedback/put', {
    args: { request: { sessionId: s1, messageId: fbMessageId, rating: 'negative', note: '官方对象格式', ifVersion: null } },
  })
  check('5.9 messageFeedback/put 兼容官方 { args: { request } } wire 格式', putObj.ok === true && putObj.value?.ok === true, JSON.stringify(putObj))
  const delObj = await rawRpc('messageFeedback/delete', {
    args: { request: { sessionId: s1, messageId: fbMessageId, ifVersion: putObj.value?.value?.version } },
  })
  check('5.10 messageFeedback/delete 兼容官方 { args: { request } } wire 格式', delObj.ok === true && delObj.value?.ok === true, JSON.stringify(delObj))

  // ---- 6. 中止回合 interrupted 标记与半截正文入 llmMessages ----
  mode = 'abort-chunk'
  const s4 = sessions.create({ title: '中止会话' }).sessionId
  sessions.selectModel(s4, 'qwen', 'qwen-max')
  await sessions.prompt(s4, { mode: 'queue', content: [{ type: 'text', text: '请停止测试' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === s4)?.running, 10_000, 's4 中止回合结束')
  const abortMsg = sessions.history(s4).events.map((e) => e.event).filter((e) => e.type === 'assistant/message').at(-1)
  check('6.1 中止回合 assistant/message 携带 interrupted:true 且 surfaceOp=append', abortMsg?.data?.interrupted === true && abortMsg?.surfaceOp === 'append')
  const shard4 = JSON.parse(fs.readFileSync(path.join(tmp, 'sessions', `${s4}.json`), 'utf8')).record
  check('6.2 中止后部分正文写入持久 llmMessages 供下一轮模型参考', shard4.llmMessages?.some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('已经说了一半')))

  // ---- 7. 回合内自动 compact 摘要落盘（X-1） ----
  mode = 'compact-tool'
  const s5 = sessions.create({ title: '压缩会话' }).sessionId
  sessions.selectModel(s5, 'qwen', 'qwen-max')
  await sessions.prompt(s5, { mode: 'queue', content: [{ type: 'text', text: '触发多工具大输出' }] })
  await waitFor(() => !sessions.list().items.find((i) => i.sessionId === s5)?.running, 15_000, 's5 压缩回合结束')
  const shard5 = JSON.parse(fs.readFileSync(path.join(tmp, 'sessions', `${s5}.json`), 'utf8')).record
  const hasSummary = typeof shard5.historySummary === 'string' && shard5.historySummary.startsWith('压缩后的历史摘要')
  const hasSummaryInLlm = shard5.llmMessages?.some((m) => typeof m.content === 'string' && m.content.startsWith('# 历史摘要'))
  check('7.1 回合内自动压缩摘要在分片落盘 historySummary 中保留（X-1 已修）', hasSummary, String(shard5.historySummary))
  check('7.2 持久 llmMessages 不重复携带 # 历史摘要 system 块', hasSummaryInLlm === false)
} catch (error) {
  check('执行过程无未捕获异常', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  if (server !== undefined) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed.length === 0 ? 0 : 1)
