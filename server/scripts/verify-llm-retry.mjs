/**
 * L-5 / G-3 验证：LLM 重试策略、Retry-After 采纳、有界退避与抖动、
 * 失败分类、空响应（EMPTY_RESPONSE）重试。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-llm-retry.mjs
 */
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
// Windows 上 `import('d:\\…')` 会被 ESM loader 判成不支持的 scheme，必须转成 file URL。
const moduleUrl = (...parts) => pathToFileURL(path.join(SERVER_ROOT, ...parts)).href

const {
  DEFAULT_RETRY_POLICY,
  backoffMs,
  chatStream,
  classifyFailure,
  normalizeRetryPolicy,
  providerRetryAfterMs,
  __setClock,
  __setSleeper,
} = await import(moduleUrl('dist', 'llm', 'executor.js'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- 纯函数：策略

check('默认 maxRetries=5', DEFAULT_RETRY_POLICY.maxRetries === 5)
check('默认 initialDelayMs=500', DEFAULT_RETRY_POLICY.initialDelayMs === 500)
check('默认 maxDelayMs=10000', DEFAULT_RETRY_POLICY.maxDelayMs === 10_000)
check('默认 jitterRatio=0.1', DEFAULT_RETRY_POLICY.jitterRatio === 0.1)

const normalized = normalizeRetryPolicy({ maxRetries: -3, initialDelayMs: -1, jitterRatio: 0.25 })
check('负数 maxRetries 回落默认 5', normalized.maxRetries === 5)
check('负数 initialDelayMs 回落默认 500', normalized.initialDelayMs === 500)
check('显式 jitterRatio 生效', normalized.jitterRatio === 0.25)
check('未知键被丢弃', !('foo' in normalizeRetryPolicy({ foo: 1 })))

// ---------------------------------------------------------------- 纯函数：分类

check('429 → RATE_LIMIT', classifyFailure(429, '') === 'RATE_LIMIT')
check('408 → SERVER（可重试）', classifyFailure(408, '') === 'SERVER')
check('503 → SERVER（可重试）', classifyFailure(503, '') === 'SERVER')
check('500 → SERVER', classifyFailure(500, '') === 'SERVER')
check('401 → AUTH（不重试）', classifyFailure(401, '') === 'AUTH')
check('403 → AUTH（不重试）', classifyFailure(403, '') === 'AUTH')
check('404 → NOT_FOUND', classifyFailure(404, '') === 'NOT_FOUND')
check('400 → BAD_REQUEST', classifyFailure(400, '') === 'BAD_REQUEST')
check(
  '400 + context_length_exceeded → CONTEXT_OVERFLOW（优先于 BAD_REQUEST）',
  classifyFailure(400, '{"error":{"code":"context_length_exceeded"}}') === 'CONTEXT_OVERFLOW',
)
check('413 → CONTEXT_OVERFLOW', classifyFailure(413, '') === 'CONTEXT_OVERFLOW')
check(
  '400 + "prompt is too long" → CONTEXT_OVERFLOW',
  classifyFailure(400, 'prompt is too long: 250000 tokens > 200000 maximum') === 'CONTEXT_OVERFLOW',
)

// ---------------------------------------------------------------- 纯函数：退避

const noJitter = { maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0 }
check('退避第 0 次 = 500ms', backoffMs(noJitter, 0) === 500)
check('退避第 1 次 = 1000ms', backoffMs(noJitter, 1) === 1000)
check('退避第 2 次 = 2000ms', backoffMs(noJitter, 2) === 2000)
check('退避第 10 次被 maxDelayMs 截断', backoffMs(noJitter, 10) === 10_000)

const jittered = { maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 }
let inRange = true
for (let sample = 0; sample < 200; sample += 1) {
  const value = backoffMs(jittered, 0)
  if (value < 450 || value > 550) inRange = false
}
check('10% 抖动始终落在 ±10% 区间', inRange)
check('jitterRatio=0 时无抖动', backoffMs(noJitter, 3) === backoffMs(noJitter, 3))

// ---------------------------------------------------------------- 纯函数：Retry-After

const headersOf = (init) => new Headers(init)
check(
  'retry-after 秒数 → 毫秒',
  providerRetryAfterMs(headersOf({ 'retry-after': '2' })) === 2000,
)
check(
  'retry-after 小数 → 毫秒（0.05s）',
  providerRetryAfterMs(headersOf({ 'retry-after': '0.05' })) === 50,
)
check('无 Retry-After → undefined', providerRetryAfterMs(headersOf({})) === undefined)

const fakeNow = 1_700_000_000_000
__setClock(() => fakeNow)
check(
  'retry-after HTTP-date → 相对当前时刻的毫秒',
  providerRetryAfterMs(headersOf({ 'retry-after': new Date(fakeNow + 5000).toUTCString() })) === 5000,
)
check(
  'x-ratelimit-reset-after 秒数 → 毫秒',
  providerRetryAfterMs(headersOf({ 'x-ratelimit-reset-after': '3' })) === 3000,
)
check(
  'x-ratelimit-reset（绝对 Unix 秒）→ 相对毫秒，而不是 1.7e12',
  providerRetryAfterMs(headersOf({ 'x-ratelimit-reset': String(Math.round((fakeNow + 4000) / 1000)) })) ===
    4000,
)
__setClock(undefined)

// ---------------------------------------------------------------- 集成：本地 mock 上游

/** 每个用例的响应脚本：函数 (attempt) => { status, headers, body } */
function startServer(script) {
  return new Promise((resolve) => {
    let attempt = 0
    const server = http.createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const index = attempt
        attempt += 1
        const step = script(index)
        res.writeHead(step.status, { 'content-type': 'application/json', ...(step.headers ?? {}) })
        res.end(step.body ?? '')
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({ server, port: address.port, attempts: () => attempt })
    })
  })
}

const SSE_OK = [
  'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"你好"},"finish_reason":null}]}',
  '',
  'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}',
  '',
  'data: [DONE]',
  '',
].join('\n')

const SSE_EMPTY = [
  'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: [DONE]',
  '',
].join('\n')

async function collect(port, extra = {}) {
  const chunks = []
  for await (const chunk of chatStream({
    provider: 'mock',
    model: 'mock-model',
    messages: [{ role: 'user', content: 'ping' }],
    route: { api: 'openai-completions', baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test' },
    ...extra,
  })) {
    chunks.push(chunk)
  }
  return chunks
}

function finishOf(chunks) {
  const finish = chunks.filter((chunk) => chunk.type === 'finish').pop()
  return finish === undefined ? undefined : finish.reason
}

function textOf(chunks) {
  return chunks
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => chunk.text)
    .join('')
}

// 注入 sleeper：记录等待时长，不真的睡。
const waits = []
__setSleeper(async (ms) => {
  waits.push(ms)
})

try {
  // ---- 用例 1：429 + Retry-After: 0 → 立刻重试并成功
  {
    waits.length = 0
    const mock = await startServer((index) =>
      index === 0
        ? { status: 429, headers: { 'retry-after': '0' }, body: '{"error":"rate limited"}' }
        : { status: 200, body: SSE_OK },
    )
    const chunks = await collect(mock.port, { retryPolicy: { maxRetries: 2, initialDelayMs: 10, jitterRatio: 0 } })
    check('429 → 重试后拿到正文', textOf(chunks).includes('你好'))
    check('429 用例共 2 次上游请求', mock.attempts() === 2, `attempts=${mock.attempts()}`)
    check('采纳 Retry-After: 0 → 等待 0ms（不叠加抖动）', waits.length === 1 && waits[0] === 0, `waits=${JSON.stringify(waits)}`)
    check('429 成功后 finish.kind=stop', finishOf(chunks)?.kind === 'stop')
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 2：500 / 500 / 200 → 两次指数退避后成功
  {
    waits.length = 0
    const mock = await startServer((index) =>
      index < 2
        ? { status: 500, body: '{"error":"boom"}' }
        : { status: 200, body: SSE_OK },
    )
    const chunks = await collect(mock.port, {
      retryPolicy: { maxRetries: 3, initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0 },
    })
    check('连续 500 → 第 3 次成功', textOf(chunks).includes('你好'))
    check('500 用例共 3 次上游请求', mock.attempts() === 3, `attempts=${mock.attempts()}`)
    check(
      '退避序列 = 500ms, 1000ms',
      JSON.stringify(waits) === JSON.stringify([500, 1000]),
      `waits=${JSON.stringify(waits)}`,
    )
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 3：400 不重试
  {
    waits.length = 0
    const mock = await startServer(() => ({ status: 400, body: '{"error":"bad request"}' }))
    const chunks = await collect(mock.port, { retryPolicy: { maxRetries: 5, initialDelayMs: 1 } })
    check('400 只请求 1 次（不重试）', mock.attempts() === 1, `attempts=${mock.attempts()}`)
    check('400 不产生等待', waits.length === 0, `waits=${JSON.stringify(waits)}`)
    check('400 → finish.kind=error', finishOf(chunks)?.kind === 'error')
    // L-7：code 改为语义码（此前是 `http-400`，上层无法区分「参数错」与「上下文超」）。
    check('400 → finish.code=bad-request', finishOf(chunks)?.code === 'bad-request', `code=${finishOf(chunks)?.code}`)
    check(
      '400 → message 里保留 http-400 与响应体摘要',
      (finishOf(chunks)?.message ?? '').includes('400') && (finishOf(chunks)?.message ?? '').includes('bad request'),
      `message=${finishOf(chunks)?.message}`,
    )
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 4：401 AUTH 不重试
  {
    const mock = await startServer(() => ({ status: 401, body: '{"error":"invalid api key"}' }))
    const chunks = await collect(mock.port, { retryPolicy: { maxRetries: 5, initialDelayMs: 1 } })
    check('401 只请求 1 次（AUTH 不重试）', mock.attempts() === 1, `attempts=${mock.attempts()}`)
    check('401 → finish.code=auth', finishOf(chunks)?.code === 'auth', `code=${finishOf(chunks)?.code}`)
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 5：重试预算耗尽 → 最后一次失败交出去
  {
    const mock = await startServer(() => ({ status: 503, body: '{"error":"unavailable"}' }))
    const chunks = await collect(mock.port, {
      retryPolicy: { maxRetries: 2, initialDelayMs: 10, jitterRatio: 0 },
    })
    check('503 用尽 maxRetries=2 → 共 3 次请求', mock.attempts() === 3, `attempts=${mock.attempts()}`)
    check('503 → finish.kind=error', finishOf(chunks)?.kind === 'error')
    check('503 → finish.code=server', finishOf(chunks)?.code === 'server', `code=${finishOf(chunks)?.code}`)
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 6：Retry-After 超过 maxDelayMs → 不等待、直接失败
  {
    waits.length = 0
    const mock = await startServer(() => ({ status: 429, headers: { 'retry-after': '120' }, body: '{}' }))
    const chunks = await collect(mock.port, {
      retryPolicy: { maxRetries: 5, initialDelayMs: 10, maxDelayMs: 10_000, jitterRatio: 0 },
    })
    check('Retry-After 120s > maxDelayMs → 只请求 1 次', mock.attempts() === 1, `attempts=${mock.attempts()}`)
    check('不进入睡眠', waits.length === 0, `waits=${JSON.stringify(waits)}`)
    check('消息里说明「超过上限」', (finishOf(chunks)?.message ?? '').includes('超过上限'))
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 7：空响应 → EMPTY_RESPONSE 重试（G-3）
  {
    waits.length = 0
    const mock = await startServer(() => ({ status: 200, body: SSE_EMPTY }))
    const chunks = await collect(mock.port, {
      retryPolicy: { maxRetries: 2, initialDelayMs: 5, jitterRatio: 0 },
    })
    check('空响应重试到 3 次上游请求', mock.attempts() === 3, `attempts=${mock.attempts()}`)
    check('空响应重试之间仍有退避', waits.length === 2, `waits=${JSON.stringify(waits)}`)
    check('空响应耗尽 → finish.kind=error', finishOf(chunks)?.kind === 'error')
    check('空响应 → finish.code=EMPTY_RESPONSE', finishOf(chunks)?.code === 'EMPTY_RESPONSE')
    check(
      'EMPTY_RESPONSE 消息说明次数',
      (finishOf(chunks)?.message ?? '').includes('连续 3 次返回空响应'),
      `message=${finishOf(chunks)?.message}`,
    )
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 8：空响应但 retryPolicy.maxRetries=0 → 不重试
  {
    const mock = await startServer(() => ({ status: 200, body: SSE_EMPTY }))
    const chunks = await collect(mock.port, { retryPolicy: { maxRetries: 0 } })
    check('maxRetries=0 → 空响应只请求 1 次', mock.attempts() === 1, `attempts=${mock.attempts()}`)
    check('maxRetries=0 → EMPTY_RESPONSE', finishOf(chunks)?.code === 'EMPTY_RESPONSE')
    await new Promise((resolve) => mock.server.close(resolve))
  }

  // ---- 用例 9：正常响应不做任何重试
  {
    waits.length = 0
    const mock = await startServer(() => ({ status: 200, body: SSE_OK }))
    const chunks = await collect(mock.port, { retryPolicy: { maxRetries: 5, initialDelayMs: 1 } })
    check('正常响应只请求 1 次', mock.attempts() === 1, `attempts=${mock.attempts()}`)
    check('正常响应无等待', waits.length === 0)
    check('正常响应正文完整', textOf(chunks).includes('你好'))
    check('正常响应 usage 透传', chunks.some((chunk) => chunk.type === 'usage'))
    await new Promise((resolve) => mock.server.close(resolve))
  }
} finally {
  __setSleeper(undefined)
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.ok ? '' : `  — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)