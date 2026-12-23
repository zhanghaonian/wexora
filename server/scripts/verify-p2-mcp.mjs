/**
 * P2 MCP 传输与请求验证。
 *
 * 用法：
 *   node server/scripts/verify-p2-mcp.mjs
 *
 * 起一个最小 MCP SSE 服务器（旧版传输：GET 长连接 + endpoint 事件 + POST），
 * 用真实的 `McpSession.forSse` 走完整链路：
 *   1. P2-11：SSE 连接、initialize、tools/list、tools/call；
 *   2. P2-9：服务端发 `elicitation/create` 时，客户端 handler 被调用并回执；
 *   3. P2-10：服务端发 `sampling/createMessage` 时，客户端 handler 被调用。
 *
 * 实现说明：TS 源码用仓库自带的 esbuild 在内存里打包。
 */
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')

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
    contents: "export { McpSession } from './client.ts';\n",
    resolveDir: path.join(SERVER_ROOT, 'src', 'mcp'),
    loader: 'ts',
    sourcefile: 'verify-p2-mcp-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'mcp', 'index.js')).href) },
})
const { McpSession } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ------------------------------------------------------------------ 假 MCP 服务器

const state = {
  sseRes: null,
  endpoint: '',
  requests: [],
  /** 服务端 -> 客户端请求的处理器（测试里注入）。 */
  serverRequests: [],
}

function sendEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

const server = http.createServer((req, res) => {
  const url = req.url ?? ''
  if (req.method === 'GET' && url.startsWith('/sse')) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    state.sseRes = res
    state.endpoint = '/messages'
    res.write(`event: endpoint\ndata: ${state.endpoint}\n\n`)
    return
  }
  if (req.method === 'POST' && url.startsWith('/messages')) {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      let message
      try {
        message = JSON.parse(body)
      } catch {
        res.writeHead(400).end()
        return
      }
      state.requests.push(message)
      res.writeHead(202).end()
      const respond = (payload) => {
        if (state.sseRes !== null) sendEvent(state.sseRes, 'message', payload)
      }
      if (message.method === 'initialize') {
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: 'fake-sse', version: '1.0.0' },
          },
        })
        return
      }
      if (message.method === 'tools/list') {
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
          },
        })
        return
      }
      if (message.method === 'tools/call') {
        respond({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: `echo:${JSON.stringify(message.params?.arguments ?? {})}` }] },
        })
        return
      }
      if (message.id !== undefined) {
        respond({ jsonrpc: '2.0', id: message.id, result: {} })
      }
    })
    return
  }
  res.writeHead(404).end()
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}`

try {
  const session = McpSession.forSse(`${base}/sse`, {})
  const handled = []
  session.setRequestHandler(async (method, params) => {
    handled.push({ method, params })
    if (method === 'elicitation/create') {
      return { action: 'accept', content: { name: 'Wexora' } }
    }
    if (method === 'sampling/createMessage') {
      return { model: 'mock', role: 'assistant', content: { type: 'text', text: 'sampled' } }
    }
    return null
  })

  // ---- P2-11：SSE 连接 + initialize ----
  const info = await session.initialize(5_000)
  check('P2-11 SSE 连接成功', state.sseRes !== null)
  check('P2-11 initialize 返回 serverInfo', info?.serverInfo?.name === 'fake-sse', JSON.stringify(info))

  const tools = await session.listTools()
  check('P2-11 tools/list 解析', Array.isArray(tools) && tools.some((tool) => tool.name === 'echo'), JSON.stringify(tools))

  const call = await session.callTool('echo', { text: 'hi' })
  check('P2-11 tools/call 返回内容', JSON.stringify(call).includes('echo:'), JSON.stringify(call))

  // ---- P2-9 / P2-10：服务端 -> 客户端请求 ----
  // 服务端主动发 elicitation，客户端 handler 应被调用并回一条 response。
  const before = state.requests.length
  sendEvent(state.sseRes, 'message', {
    jsonrpc: '2.0',
    id: 9001,
    method: 'elicitation/create',
    params: { message: '你的名字？', requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } },
  })
  await new Promise((resolve) => setTimeout(resolve, 300))
  check('P2-9 elicitation handler 被调用', handled.some((item) => item.method === 'elicitation/create'), JSON.stringify(handled))
  check('P2-9 elicitation 回执已发送', state.requests.slice(before).some((item) => item.id === 9001 && item.result?.action === 'accept'), JSON.stringify(state.requests.slice(before)))

  sendEvent(state.sseRes, 'message', {
    jsonrpc: '2.0',
    id: 9002,
    method: 'sampling/createMessage',
    params: { messages: [{ role: 'user', content: 'hi' }], maxTokens: 64 },
  })
  await new Promise((resolve) => setTimeout(resolve, 300))
  check('P2-10 sampling handler 被调用', handled.some((item) => item.method === 'sampling/createMessage'), JSON.stringify(handled))
  check('P2-10 sampling 回执已发送', state.requests.some((item) => item.id === 9002 && item.result?.content?.text === 'sampled'), JSON.stringify(state.requests.filter((item) => item.id === 9002)))

  await session.close()
  check('P2-11 close 后不再存活', session.isAlive() === false)
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  // SSE 长连接会让 `server.close()` 一直等；先掐断所有连接。
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)