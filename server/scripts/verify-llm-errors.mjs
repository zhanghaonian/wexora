/**
 * L-7 验证：上游错误的语义分类、上下文超限（压缩后重试的信号）、
 * 密钥不进 URL / 不进错误消息、缺 key 时本地前置失败。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-llm-errors.mjs
 */
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
// Windows 上 `import('d:\\…')` 会被 ESM loader 判成不支持的 scheme，必须转成 file URL。
const moduleUrl = (...parts) => pathToFileURL(path.join(SERVER_ROOT, ...parts)).href

const {
  chatStream,
  classifyFailure,
  classifyUpstreamError,
  isContextOverflow,
} = await import(moduleUrl('dist', 'llm', 'executor.js'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- 纯函数：分类映射

const cases = [
  // [status, body, expected]
  [400, '{"error":{"code":"context_length_exceeded"}}', 'context-overflow'],
  [400, 'prompt is too long: 250000 tokens > 200000 maximum', 'context-overflow'],
  [400, '{"error":"This model\'s maximum context length is 128000 tokens"}', 'context-overflow'],
  [413, 'Payload Too Large', 'context-overflow'],
  [400, '{"error":"input token count exceeds the maximum"}', 'context-overflow'],
  [400, '{"error":"bad request"}', 'bad-request'],
  [422, '{"error":"unprocessable"}', 'bad-request'],
  [429, '{}', 'rate-limit'],
  [401, '{}', 'auth'],
  [403, '{}', 'auth'],
  [404, '{}', 'not-found'],
  [500, '{}', 'server'],
  [502, '{}', 'server'],
  [503, '{}', 'server'],
  [529, '{}', 'server'],
]

for (const [status, body, expected] of cases) {
  check(
    `classifyUpstreamError(${status}, ${JSON.stringify(body).slice(0, 40)}) → ${expected}`,
    classifyUpstreamError(status, body) === expected,
    `got ${classifyUpstreamError(status, body)}`,
  )
}

check(
  'context-overflow 优先于 bad-request（上游用 400 表达超限）',
  classifyUpstreamError(400, 'context_length_exceeded') === 'context-overflow',
)
check(
  'classifyUpstreamError 与 classifyFailure 同源（同判据顺序）',
  classifyUpstreamError(400, 'context_length_exceeded') === 'context-overflow' &&
    classifyFailure(400, 'context_length_exceeded') === 'CONTEXT_OVERFLOW',
)

// 未命中任何具名模式时不能返回 undefined / null（否则上层 switch 漏分支）。
// 归到哪一类是有意的：任何 >= 400 的未具名状态码都是「客户端请求被拒」，
// 落到 bad-request（4xx 的兜底）；只有「压根没拿到 HTTP 状态」（0 / 传输层）
// 才是 unknown —— 后者可能是瞬态故障，和「请求写错了」不该混为一类。
for (const status of [418, 499, 451]) {
  check(
    `未具名的 ${status} → bad-request（4xx 兜底，不是 undefined）`,
    classifyUpstreamError(status, '') === 'bad-request',
  )
}
for (const status of [0, -1]) {
  check(
    `无 HTTP 状态的 ${status} → unknown（不是 undefined）`,
    classifyUpstreamError(status, '') === 'unknown',
  )
}
check('未具名状态码绝不为 undefined', classifyUpstreamError(418, '') !== undefined)

check('isContextOverflow("context-overflow") = true', isContextOverflow('context-overflow') === true)
check('isContextOverflow("bad-request") = false', isContextOverflow('bad-request') === false)
check('isContextOverflow(undefined) = false', isContextOverflow(undefined) === false)

// ---------------------------------------------------------------- 集成：密钥泄漏面

/** 每个用例的响应脚本：函数 (attempt, req) => { status, headers, body } */
function startServer(script) {
  return new Promise((resolve) => {
    let attempt = 0
    const seen = []
    const server = http.createServer((req, res) => {
      const url = req.url ?? ''
      const headers = { ...req.headers }
      req.resume()
      req.on('end', () => {
        const index = attempt
        attempt += 1
        seen.push({ url, headers })
        const step = script(index, { url, headers })
        res.writeHead(step.status, { 'content-type': 'application/json', ...(step.headers ?? {}) })
        res.end(step.body ?? '')
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({ server, port: address.port, attempts: () => attempt, seen })
    })
  })
}

function finishOf(chunks) {
  const finish = chunks.filter((chunk) => chunk.type === 'finish').pop()
  return finish === undefined ? undefined : finish.reason
}

async function collect(options) {
  const chunks = []
  for await (const chunk of chatStream(options)) chunks.push(chunk)
  return chunks
}

// ---- 用例 A：错误消息里不含 path / query / 密钥
{
  const secret = 'sk-secret-should-never-leak'
  const mock = await startServer(() => ({ status: 500, body: '{"error":"boom"}' }))
  const chunks = await collect({
    provider: 'mock',
    model: 'mock-model',
    messages: [{ role: 'user', content: 'ping' }],
    route: {
      api: 'openai-completions',
      baseURL: `http://127.0.0.1:${mock.port}/v1`,
      apiKey: secret,
    },
    retryPolicy: { maxRetries: 0 },
  })
  const message = finishOf(chunks)?.message ?? ''
  check('500 错误消息包含 origin（便于定位端点）', message.includes('127.0.0.1'), `message=${message}`)
  check('错误消息不含 API Key', !message.includes(secret), `message=${message}`)
  check('错误消息不含路径 /chat/completions', !message.includes('/chat/completions'), `message=${message}`)
  check('错误消息不含 query 串', !message.includes('?'), `message=${message}`)
  await new Promise((resolve) => mock.server.close(resolve))
}

// ---- 用例 B：Gemini 的 key 走 header，不进 URL
{
  const secret = 'AIza-secret-should-never-be-in-url'
  const mock = await startServer(() => ({ status: 500, body: '{"error":"boom"}' }))
  const chunks = await collect({
    provider: 'gemini',
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: 'ping' }],
    route: {
      api: 'gemini-generateContent',
      baseURL: `http://127.0.0.1:${mock.port}`,
      apiKey: secret,
    },
    retryPolicy: { maxRetries: 0 },
  })
  const seen = mock.seen[0] ?? { url: '', headers: {} }
  check('Gemini 请求 URL 不含 key 参数', !/key=/.test(seen.url), `url=${seen.url}`)
  check('Gemini 请求 URL 不含密钥', !seen.url.includes(secret), `url=${seen.url}`)
  check(
    'Gemini 密钥通过 x-goog-api-key 头传递',
    seen.headers['x-goog-api-key'] === secret,
    `header=${JSON.stringify(seen.headers['x-goog-api-key'])}`,
  )
  check(
    'Gemini 错误消息不含密钥',
    !(finishOf(chunks)?.message ?? '').includes(secret),
    `message=${finishOf(chunks)?.message}`,
  )
  await new Promise((resolve) => mock.server.close(resolve))
}

// ---- 用例 C：缺 key 时本地前置失败（不打上游）
{
  const mock = await startServer(() => ({ status: 200, body: '{}' }))
  const chunks = await collect({
    provider: 'mock',
    model: 'mock-model',
    messages: [{ role: 'user', content: 'ping' }],
    route: { api: 'openai-completions', baseURL: `http://127.0.0.1:${mock.port}/v1`, apiKey: '' },
    retryPolicy: { maxRetries: 3, initialDelayMs: 1 },
  })
  check('缺 key → finish.kind=error', finishOf(chunks)?.kind === 'error')
  check('缺 key → finish.code=auth', finishOf(chunks)?.code === 'auth', `code=${finishOf(chunks)?.code}`)
  check('缺 key → 一次上游请求都不发（本地前置检查）', mock.attempts() === 0, `attempts=${mock.attempts()}`)
  check(
    '缺 key 提示可执行的修复路径',
    (finishOf(chunks)?.message ?? '').includes('设置') && (finishOf(chunks)?.message ?? '').includes('API Key'),
    `message=${finishOf(chunks)?.message}`,
  )
  await new Promise((resolve) => mock.server.close(resolve))
}

// ---- 用例 D：Ollama 不需要 key（不能被前置检查拦下）
{
  const mock = await startServer(() => ({
    status: 200,
    body: JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true, prompt_eval_count: 3, eval_count: 2 }),
  }))
  const chunks = await collect({
    provider: 'local',
    model: 'llama3',
    messages: [{ role: 'user', content: 'ping' }],
    route: { api: 'ollama', baseURL: `http://127.0.0.1:${mock.port}`, apiKey: '' },
    retryPolicy: { maxRetries: 0 },
  })
  check('Ollama 无 key 也能发请求', mock.attempts() === 1, `attempts=${mock.attempts()}`)
  check(
    'Ollama 无 key 不被 auth 拦截',
    finishOf(chunks)?.code !== 'auth',
    `code=${finishOf(chunks)?.code}`,
  )
  await new Promise((resolve) => mock.server.close(resolve))
}

// ---- 用例 E：上下文超限在「未产出内容」时不会被当成成功
{
  const mock = await startServer(() => ({
    status: 400,
    body: '{"error":{"code":"context_length_exceeded","message":"maximum context length is 128000 tokens"}}',
  }))
  const chunks = await collect({
    provider: 'mock',
    model: 'mock-model',
    messages: [{ role: 'user', content: 'ping' }],
    route: { api: 'openai-completions', baseURL: `http://127.0.0.1:${mock.port}/v1`, apiKey: 'sk-test' },
    retryPolicy: { maxRetries: 0 },
  })
  check('context-overflow → finish.kind=error', finishOf(chunks)?.kind === 'error')
  check(
    'context-overflow → finish.code=context-overflow（上层据此压缩重试）',
    finishOf(chunks)?.code === 'context-overflow',
    `code=${finishOf(chunks)?.code}`,
  )
  check('context-overflow 不重试（不是瞬态错误）', mock.attempts() === 1, `attempts=${mock.attempts()}`)
  await new Promise((resolve) => mock.server.close(resolve))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.ok ? '' : `  — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)