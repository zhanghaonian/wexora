/**
 * L-6 验证：空闲超时（idle watchdog）、总超时、调用方取消三者必须可区分。
 *
 * 旧实现把「上游卡住」和「用户点停止」都落成 `kind:'aborted'`，用户看到的
 * 文案一样，运维也分不清是谁砍的。这里逐条断言 finish.reason.code。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-llm-timeout.mjs
 */
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const moduleUrl = (...parts) => pathToFileURL(path.join(SERVER_ROOT, ...parts)).href

const { chatStream } = await import(moduleUrl('dist', 'llm', 'executor.js'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const CHUNK = (text) =>
  `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  })}\n\n`

const DONE = `data: ${JSON.stringify({
  id: 'c1',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
})}\n\ndata: [DONE]\n\n`

/** 每个请求都会收到一条 onRequest(req, res, index) 回调。 */
function startServer(onRequest) {
  return new Promise((resolve) => {
    let index = 0
    const sockets = new Set()
    const server = http.createServer((req, res) => {
      req.resume()
      sockets.add(res)
      res.on('close', () => sockets.delete(res))
      onRequest(req, res, index)
      index += 1
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: () =>
          new Promise((done) => {
            for (const res of sockets) res.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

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

// ---------------------------------------------------------------- 用例 1：空闲超时

{
  // 发一个 chunk 之后完全静默：TCP 半开 / 网关吞包的典型形态。
  const mock = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(CHUNK('开'))
  })
  const startedAt = Date.now()
  const chunks = await collect(mock.port, { idleTimeoutMs: 300, totalTimeoutMs: 30_000 })
  const elapsed = Date.now() - startedAt
  check('空闲超时：finish.kind=error', finishOf(chunks)?.kind === 'error')
  check('空闲超时：finish.code=LLM_TIMEOUT', finishOf(chunks)?.code === 'LLM_TIMEOUT', `code=${finishOf(chunks)?.code}`)
  check('空闲超时：消息含「空闲」', (finishOf(chunks)?.message ?? '').includes('空闲'))
  check('空闲超时：约 300ms 内返回（不是等到总超时）', elapsed < 3_000, `elapsed=${elapsed}ms`)
  check('空闲超时：已收到的正文保留', textOf(chunks).includes('开'))
  await mock.close()
}

// ---------------------------------------------------------------- 用例 2：持续输出不误伤

{
  // 每 80ms 一个 chunk，共 6 个：任何时刻的间隔都远小于 300ms 阈值。
  const mock = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let sent = 0
    const timer = setInterval(() => {
      if (sent >= 6) {
        clearInterval(timer)
        res.write(DONE)
        res.end()
        return
      }
      sent += 1
      res.write(CHUNK(`段${sent}`))
    }, 80)
  })
  const chunks = await collect(mock.port, { idleTimeoutMs: 300, totalTimeoutMs: 30_000 })
  check('持续输出：不被空闲超时切断', finishOf(chunks)?.kind === 'stop', `kind=${finishOf(chunks)?.kind}`)
  check('持续输出：正文完整（6 段）', textOf(chunks) === '段1段2段3段4段5段6', `text=${textOf(chunks)}`)
  await mock.close()
}

// ---------------------------------------------------------------- 用例 3：总超时

{
  // 上游连响应头都不发。
  const mock = await startServer(() => {})
  const startedAt = Date.now()
  const chunks = await collect(mock.port, { idleTimeoutMs: 0, totalTimeoutMs: 300 })
  const elapsed = Date.now() - startedAt
  check('总超时：finish.kind=error', finishOf(chunks)?.kind === 'error')
  check('总超时：finish.code=LLM_TIMEOUT', finishOf(chunks)?.code === 'LLM_TIMEOUT', `code=${finishOf(chunks)?.code}`)
  check('总超时：约 300ms 内返回', elapsed < 3_000, `elapsed=${elapsed}ms`)
  check('总超时：不会被误判成「用户取消」', finishOf(chunks)?.kind !== 'aborted')
  await mock.close()
}

// ---------------------------------------------------------------- 用例 4：调用方取消

{
  const mock = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(CHUNK('半截'))
  })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 200)
  const chunks = await collect(mock.port, {
    idleTimeoutMs: 0,
    totalTimeoutMs: 30_000,
    signal: controller.signal,
  })
  clearTimeout(timer)
  check('调用方取消：finish.kind=aborted', finishOf(chunks)?.kind === 'aborted', `kind=${finishOf(chunks)?.kind}`)
  check('调用方取消：finish.code=LLM_ABORTED', finishOf(chunks)?.code === 'LLM_ABORTED')
  check('调用方取消：不会被误判成超时', finishOf(chunks)?.code !== 'LLM_TIMEOUT')
  await mock.close()
}

// ---------------------------------------------------------------- 用例 5：环境变量阈值生效

{
  // 子进程里只设环境变量、不传 idleTimeoutMs / totalTimeoutMs，验证默认值接线。
  const mock = await startServer(() => {})
  const script = `
    const { chatStream } = await import(${JSON.stringify(moduleUrl('dist', 'llm', 'executor.js'))})
    const chunks = []
    for await (const chunk of chatStream({
      provider: 'mock', model: 'mock-model',
      messages: [{ role: 'user', content: 'ping' }],
      route: { api: 'openai-completions', baseURL: ${JSON.stringify(`http://127.0.0.1:${mock.port}/v1`)}, apiKey: 'k' },
    })) chunks.push(chunk)
    const finish = chunks.filter((c) => c.type === 'finish').pop()
    console.log(JSON.stringify(finish?.reason ?? null))
  `
  const startedAt = Date.now()
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, WEXORA_LLM_TOTAL_TIMEOUT_MS: '400', WEXORA_LLM_IDLE_TIMEOUT_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = await new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (buf) => {
      stdout += String(buf)
    })
    child.stderr.on('data', (buf) => {
      stderr += String(buf)
    })
    child.on('close', () => resolve({ stdout, stderr }))
  })
  const elapsed = Date.now() - startedAt
  let reason = null
  try {
    reason = JSON.parse(output.stdout.trim().split('\n').pop() ?? 'null')
  } catch {
    reason = null
  }
  check('WEXORA_LLM_TOTAL_TIMEOUT_MS 生效（约 400ms 返回）', elapsed < 5_000, `elapsed=${elapsed}ms`)
  check('环境变量阈值 → LLM_TIMEOUT', reason?.code === 'LLM_TIMEOUT', `reason=${JSON.stringify(reason)} stderr=${output.stderr.slice(0, 120)}`)
  await mock.close()
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.ok ? '' : `  — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)