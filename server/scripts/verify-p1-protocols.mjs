/**
 * P1 协议与上下文验证。
 *
 * 用法：
 *   node server/scripts/verify-p1-protocols.mjs
 *
 * 起一个本地 HTTP 服务，按协议返回 canned SSE，直接驱动 `chatStream`：
 *   1. Gemini `generateContent`：文本 / 工具调用 / usage / thinkingConfig；
 *   2. Azure OpenAI：URL 形态（deployments + api-version）与 `api-key` 头；
 *   3. Bedrock Converse：SigV4 头 + 事件流解析；
 *   4. Responses：`prompt_cache_key`；
 *   5. 未配置 AWS 凭据时 Bedrock 返回可读错误而不是裸异常。
 *
 * 实现说明：executor.ts 是 TypeScript，用仓库自带的 esbuild 在内存里打包
 * （与 verify-tools.mjs 同一套做法）。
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
    contents: "export { chatStream } from './executor.ts';\n",
    resolveDir: path.join(SERVER_ROOT, 'src', 'llm'),
    loader: 'ts',
    sourcefile: 'verify-p1-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'llm', 'index.js')).href) },
})
const { chatStream } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

/** 收集一次 chatStream 的全部 chunk。 */
async function collect(request) {
  const chunks = []
  for await (const chunk of chatStream(request)) chunks.push(chunk)
  return chunks
}

function textOf(chunks) {
  return chunks
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => chunk.text)
    .join('')
}

// ------------------------------------------------------------------ 本地服务

const seen = []
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    seen.push({ url: req.url ?? '', headers: req.headers, body })
    const send = (payload) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const line of payload) res.write(line)
      res.end()
    }
    if ((req.url ?? '').includes(':streamGenerateContent')) {
      // Gemini：文本 + 工具调用 + usage。
      send([
        'data: {"candidates":[{"content":{"parts":[{"text":"你好"}],"role":"model"}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"a.txt"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}\n\n',
      ])
      return
    }
    if ((req.url ?? '').includes('/converse-stream')) {
      // Bedrock Converse 事件流。
      send([
        'data: {"contentBlockDelta":{"delta":{"text":"你好"}}}\n\n',
        'data: {"contentBlockDelta":{"delta":{"toolUse":{"toolUseId":"t1","name":"read_file","input":"{\\"path\\":\\"a.txt\\"}"}}}}\n\n',
        'data: {"messageStop":{"stopReason":"end_turn"}}\n\n',
        'data: {"metadata":{"usage":{"inputTokens":3,"outputTokens":2,"totalTokens":5}}}\n\n',
      ])
      return
    }
    // OpenAI / Azure 形状。
    send([
      'data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ])
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}`

try {
  // ---- 1. Gemini ----
  seen.length = 0
  const gemini = await collect({
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: '你好' }],
    route: { api: 'gemini-generateContent', baseURL: base, apiKey: 'k' },
    thinkingBudget: 4096,
  })
  check('Gemini 解析出文本', textOf(gemini) === '你好', JSON.stringify(textOf(gemini)))
  check('Gemini 解析出工具调用', gemini.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call' && chunk.block.name === 'read_file'))
  check('Gemini usage 透传', gemini.some((chunk) => chunk.type === 'usage' && chunk.usage.output_tokens === 2))
  check('Gemini 请求带 thinkingConfig', (() => {
    const entry = seen.find((item) => item.url.includes(':streamGenerateContent'))
    return entry !== undefined && JSON.parse(entry.body).generationConfig?.thinkingConfig?.thinkingBudget === 4096
  })())
  check('Gemini URL 带 key', (() => {
    const entry = seen.find((item) => item.url.includes(':streamGenerateContent'))
    return entry !== undefined && entry.url.includes('key=k')
  })())

  // ---- 2. Azure ----
  seen.length = 0
  const azure = await collect({
    provider: 'azure',
    model: 'my-deployment',
    messages: [{ role: 'user', content: '你好' }],
    route: { api: 'azure-openai', baseURL: base, apiKey: 'azure-key' },
  })
  check('Azure 解析出文本', textOf(azure) === '你好', JSON.stringify(textOf(azure)))
  check('Azure URL 是 deployments 形态', (() => {
    const entry = seen[0]
    return entry !== undefined && entry.url.includes('/openai/deployments/my-deployment/chat/completions') && entry.url.includes('api-version=')
  })())
  check('Azure 用 api-key 头', (() => {
    const entry = seen[0]
    return entry !== undefined && entry.headers['api-key'] === 'azure-key'
  })())

  // ---- 3. Bedrock（无凭据） ----
  delete process.env.AWS_ACCESS_KEY_ID
  delete process.env.AWS_SECRET_ACCESS_KEY
  const bedrockNoCreds = await collect({
    provider: 'bedrock',
    model: 'anthropic.claude-sonnet-4-20250514-v1:0',
    messages: [{ role: 'user', content: '你好' }],
    route: { api: 'bedrock-converse', baseURL: base },
  })
  check(
    'Bedrock 无凭据返回可读错误',
    bedrockNoCreds.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'error' && chunk.reason.code === 'AWS_CREDENTIALS_MISSING'),
    JSON.stringify(bedrockNoCreds.at(-1)),
  )

  // ---- 4. Bedrock（有凭据） ----
  process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE'
  process.env.AWS_SECRET_ACCESS_KEY = 'SECRETEXAMPLE'
  process.env.AWS_REGION = 'us-east-1'
  seen.length = 0
  const bedrock = await collect({
    provider: 'bedrock',
    model: 'anthropic.claude-sonnet-4-20250514-v1:0',
    messages: [{ role: 'user', content: '你好' }],
    route: { api: 'bedrock-converse', baseURL: base },
  })
  check('Bedrock 解析出文本', textOf(bedrock) === '你好', JSON.stringify(textOf(bedrock)))
  check('Bedrock 解析出工具调用', bedrock.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call' && chunk.block.name === 'read_file'))
  check('Bedrock 请求带 SigV4 头', (() => {
    const entry = seen[0]
    return entry !== undefined && typeof entry.headers.authorization === 'string' && entry.headers.authorization.startsWith('AWS4-HMAC-SHA256 ')
  })())
  check('Bedrock URL 是 converse-stream', (() => {
    const entry = seen[0]
    return entry !== undefined && entry.url.includes('/converse-stream')
  })())
  delete process.env.AWS_ACCESS_KEY_ID
  delete process.env.AWS_SECRET_ACCESS_KEY
  delete process.env.AWS_REGION

  // ---- 5. Responses：prompt_cache_key ----
  seen.length = 0
  await collect({
    provider: 'openai',
    model: 'gpt-4.1',
    messages: [{ role: 'user', content: '你好' }],
    route: { api: 'openai-responses', baseURL: base, apiKey: 'k' },
    cacheKey: 'session-abc',
  })
  check('Responses 请求带 prompt_cache_key', (() => {
    const entry = seen[0]
    return entry !== undefined && JSON.parse(entry.body).prompt_cache_key === 'session-abc'
  })())

  // ---- 6. 未知协议仍然明确报错 ----
  let threw = false
  try {
    await collect({
      provider: 'x',
      model: 'y',
      messages: [{ role: 'user', content: 'hi' }],
      route: { api: 'not-a-protocol', baseURL: base },
    })
  } catch {
    threw = true
  }
  check('未知协议抛错', threw)

  // ---- 7. P1-3 / P1-4 / P1-5：Anthropic 请求体 ----
  seen.length = 0
  await collect({
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '第一轮' },
      {
        role: 'assistant',
        content: '上一轮正文',
        reasoning: '上一轮思考',
        reasoningSignature: 'sig-abc',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '文件内容' },
      { role: 'user', content: '第二轮' },
    ],
    route: { api: 'anthropic-messages', baseURL: base, apiKey: 'k' },
    thinkingBudget: 8192,
    cacheControl: true,
  })
  const anthropicBody = (() => {
    const entry = seen[0]
    return entry === undefined ? undefined : JSON.parse(entry.body)
  })()
  check('P1-4 Anthropic 请求带 thinking 预算', anthropicBody?.thinking?.budget_tokens === 8192, JSON.stringify(anthropicBody?.thinking))
  check('P1-4 max_tokens 大于预算', (anthropicBody?.max_tokens ?? 0) > 8192, String(anthropicBody?.max_tokens))
  check('P1-5 system 块带 cache_control', anthropicBody?.system?.[0]?.cache_control?.type === 'ephemeral', JSON.stringify(anthropicBody?.system))
  check('P1-5 最后一条 user 消息带 cache_control', (() => {
    const messages = anthropicBody?.messages ?? []
    const last = messages.at(-1)
    return last?.role === 'user' && Array.isArray(last.content) && last.content[0]?.cache_control?.type === 'ephemeral'
  })(), JSON.stringify(anthropicBody?.messages?.at(-1)))
  check('P1-3 thinking 块带签名回灌', (() => {
    const messages = anthropicBody?.messages ?? []
    const assistant = messages.find((message) => message.role === 'assistant')
    const thinking = (assistant?.content ?? []).find((block) => block.type === 'thinking')
    return thinking?.thinking === '上一轮思考' && thinking?.signature === 'sig-abc'
  })(), JSON.stringify(anthropicBody?.messages?.find((message) => message.role === 'assistant')))

  // ---- 8. P1-3：OpenAI 兼容协议回灌 reasoning_content ----
  seen.length = 0
  await collect({
    provider: 'deepseek',
    model: 'deepseek-chat',
    messages: [
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: '上一轮正文', reasoning: '上一轮思考', reasoningSignature: 'sig' },
    ],
    route: { api: 'openai-completions', baseURL: base, apiKey: 'k' },
  })
  check('P1-3 OpenAI 兼容回灌 reasoning_content', (() => {
    const entry = seen[0]
    if (entry === undefined) return false
    const body = JSON.parse(entry.body)
    const assistant = (body.messages ?? []).find((message) => message.role === 'assistant')
    return assistant?.reasoning_content === '上一轮思考' && assistant?.reasoningSignature === undefined
  })(), JSON.stringify(seen[0]?.body?.slice(0, 300)))
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  await new Promise((resolve) => server.close(resolve))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)