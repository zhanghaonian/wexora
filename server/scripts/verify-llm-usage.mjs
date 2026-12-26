/**
 * L-1 / L-4 / L-9 / X-4 验证：用量记账闭环。
 *
 * 覆盖：
 *   - L-1：Anthropic / Responses / Ollama 三条协议现在会产出 usage chunk；
 *   - L-4：缓存命中不双重计费、Bedrock 不恒 $0、未定价返回 priced:false；
 *   - L-9：`recordLlmCall` 按 purpose 落账、`usageSummary` 可按用途切片、
 *          热路径 appendFileSync 不会每次全量重写；
 *   - X-4：回合 token 按「输入 + 输出」计（这里用 usage 累加口径断言）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-llm-usage.mjs
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
// Windows 上 `import('d:\\…')` 会被 ESM loader 判成不支持的 scheme，必须转成 file URL。
const moduleUrl = (...parts) => pathToFileURL(path.join(SERVER_ROOT, ...parts)).href

// usage.ts 在模块加载时就会创建 usage.jsonl，所以必须先重定向数据目录。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-verify-usage-'))
process.env.WEXORA_SERVER_DATA = dataDir

const { chatStream } = await import(moduleUrl('dist', 'llm', 'executor.js'))
const { estimateCost, usageTokens, normalizeModelId } = await import(moduleUrl('dist', 'llm', 'pricing.js'))
const { recordLlmCall, usageSummary, listUsage, usageRecordCount, USAGE_PURPOSES } = await import(
  moduleUrl('dist', 'services', 'usage.js')
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- 协议：usage 产出

/** 每个用例的响应脚本：函数 (attempt, req) => { status, headers, body } */
function startServer(script) {
  return new Promise((resolve) => {
    let attempt = 0
    const seen = []
    const server = http.createServer((req, res) => {
      const url = req.url ?? ''
      req.resume()
      req.on('end', () => {
        const index = attempt
        attempt += 1
        seen.push({ url, headers: { ...req.headers } })
        const step = script(index, { url })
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

async function collect(options) {
  const chunks = []
  for await (const chunk of chatStream(options)) chunks.push(chunk)
  return chunks
}

const usageOf = (chunks) => chunks.find((chunk) => chunk.type === 'usage')?.usage

// ---- L-1：Anthropic（message_start 给输入、message_delta 给输出）
{
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":1200,"output_tokens":1,"cache_read_input_tokens":800,"cache_creation_input_tokens":100}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n')
  const mock = await startServer(() => ({ status: 200, body: sse }))
  const chunks = await collect({
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'ping' }],
    route: { api: 'anthropic-messages', baseURL: `http://127.0.0.1:${mock.port}/v1`, apiKey: 'sk-ant' },
    retryPolicy: { maxRetries: 0 },
  })
  const usage = usageOf(chunks)
  check('L-1 Anthropic 产出 usage chunk', usage !== undefined)
  check('L-1 Anthropic 输入侧来自 message_start', usage?.input_tokens === 1200, `got ${JSON.stringify(usage)}`)
  check('L-1 Anthropic 输出侧来自 message_delta', usage?.output_tokens === 42, `got ${JSON.stringify(usage)}`)
  check('L-1 Anthropic 缓存读被带上', usage?.cache_read_input_tokens === 800, `got ${JSON.stringify(usage)}`)
  check('L-1 Anthropic 缓存写被带上', usage?.cache_creation_input_tokens === 100, `got ${JSON.stringify(usage)}`)
  await new Promise((resolve) => mock.server.close(resolve))
}

// ---- L-1：OpenAI Responses（response.usage）
{
  const sse = [
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"hi"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":3000,"output_tokens":150,"total_tokens":3150,"input_tokens_details":{"cached_tokens":2000},"output_tokens_details":{"reasoning_tokens":50}}}}',
    '',
  ].join('\n')
  const mock = await startServer(() => ({ status: 200, body: sse }))
  const chunks = await collect({
    provider: 'openai',
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'ping' }],
    route: { api: 'openai-responses', baseURL: `http://127.0.0.1:${mock.port}/v1`, apiKey: 'sk-test' },
    retryPolicy: { maxRetries: 0 },
  })
  const usage = usageOf(chunks)
  check('L-1 Responses 产出 usage chunk', usage !== undefined)
  check('L-1 Responses 输入 / 输出正确', usage?.input_tokens === 3000 && usage?.output_tokens === 150, `got ${JSON.stringify(usage)}`)
  check(
    'L-1 Responses 缓存命中映射为 prompt_cache_hit_tokens',
    usage?.prompt_cache_hit_tokens === 2000,
    `got ${JSON.stringify(usage)}`,
  )
  await new Promise((resolve) => mock.server.close(resolve))
}

// ---- L-1：Ollama（prompt_eval_count / eval_count）
{
  const body = [
    JSON.stringify({ message: { role: 'assistant', content: 'hi' }, done: false }),
    JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 77, eval_count: 9 }),
    '',
  ].join('\n')
  const mock = await startServer(() => ({ status: 200, body }))
  const chunks = await collect({
    provider: 'ollama',
    model: 'llama3',
    messages: [{ role: 'user', content: 'ping' }],
    route: { api: 'ollama', baseURL: `http://127.0.0.1:${mock.port}`, apiKey: '' },
    retryPolicy: { maxRetries: 0 },
  })
  const usage = usageOf(chunks)
  check('L-1 Ollama 产出 usage chunk', usage !== undefined)
  check('L-1 Ollama 输入 / 输出正确', usage?.input_tokens === 77 && usage?.output_tokens === 9, `got ${JSON.stringify(usage)}`)
  await new Promise((resolve) => mock.server.close(resolve))
}

// ---- L-1：三条路径的 usage 都能算出非 0 成本
{
  const anthropicCost = estimateCost('anthropic', 'claude-sonnet-4-5', {
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_input_tokens: 500,
  })
  const ollamaCost = estimateCost('ollama', 'llama3', { input_tokens: 1000, output_tokens: 100 })
  check('L-1 Anthropic 成本 > 0', anthropicCost.total > 0, `total=${anthropicCost.total}`)
  check('L-1 Ollama 成本 = 0 但 priced=true（本地推理不计费）', ollamaCost.total === 0 && ollamaCost.priced === true)
}

// ---------------------------------------------------------------- L-4：价格表

check(
  'L-4 OpenAI 缓存不双重计费（1M prompt / 500K cached → 1.875）',
  Math.abs(
    estimateCost('openai', 'gpt-4o', { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 500_000 } }).total -
      1.875,
  ) < 1e-6,
)
check(
  'L-4 DeepSeek 缓存价 0.07（不是 0.027）',
  Math.abs(
    estimateCost('deepseek', 'deepseek-chat', { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 1_000_000 }).cacheReadCost -
      0.07,
  ) < 1e-6,
)
check(
  'L-4 Bedrock 三条 id 都 priced 且 total>0',
  ['anthropic.claude-sonnet-4-20250514-v1:0', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'anthropic.claude-opus-4-1-20250805-v1:0'].every(
    (model) => {
      const cost = estimateCost('bedrock', model, { input_tokens: 1_000_000, output_tokens: 1_000_000 })
      return cost.priced && cost.total > 0
    },
  ),
)
check(
  'L-4 未定价模型 priced=false（不是静默 0）',
  estimateCost('openai', 'model-from-2099', { prompt_tokens: 1_000_000 }).priced === false,
)
check('L-4 normalizeModelId 去 Bedrock 前缀', normalizeModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0') === 'claude-sonnet-4-5-20250929')
check('L-4 usageTokens 覆盖 Gemini cachedContentTokenCount', usageTokens({ promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 40 }).cacheReadTokens === 40)

// ---------------------------------------------------------------- L-9：按用途落账

// 每个 purpose 记一条，usage 都带可识别的 token 数。
for (const purpose of USAGE_PURPOSES) {
  recordLlmCall({
    purpose,
    provider: 'openai',
    model: 'gpt-4o',
    usage: { prompt_tokens: 1000, completion_tokens: 100 },
    ...(purpose === 'chat' ? { sessionId: 'sess-usage-verify' } : {}),
    ...(purpose === 'title' ? { botId: 'bot-usage-verify' } : {}),
    durationMs: 12,
    ok: true,
  })
}

const summary = usageSummary()
check('L-9 记录了全部 7 种用途', summary.calls >= USAGE_PURPOSES.length, `calls=${summary.calls}`)
check(
  'L-9 byPurpose 覆盖全部用途',
  USAGE_PURPOSES.every((purpose) => summary.byPurpose.some((item) => item.purpose === purpose)),
  `purposes=${JSON.stringify(summary.byPurpose.map((item) => item.purpose))}`,
)
check('L-9 byModel 有聚合', summary.byModel.length > 0)
check('L-9 bySession 有聚合', summary.bySession.some((item) => item.sessionId === 'sess-usage-verify'))
check('L-9 byBot 有聚合', summary.byBot.some((item) => item.botId === 'bot-usage-verify'))
check(
  'L-9 汇总含缓存 / 未定价计数字段',
  'totalCacheReadTokens' in summary && 'totalCacheWriteTokens' in summary && 'unpricedCalls' in summary,
)

const byPurposeFiltered = usageSummary({ purpose: 'eval' })
check(
  'L-9 usageSummary({purpose}) 过滤生效',
  byPurposeFiltered.calls === 1 && byPurposeFiltered.byPurpose.every((item) => item.purpose === 'eval'),
  `calls=${byPurposeFiltered.calls}`,
)

const bySessionFiltered = usageSummary({ sessionId: 'sess-usage-verify' })
check('L-9 usageSummary({sessionId}) 过滤生效', bySessionFiltered.calls === 1)

const byBotFiltered = usageSummary({ botId: 'bot-usage-verify' })
check('L-9 usageSummary({botId}) 过滤生效', byBotFiltered.calls === 1)

const sinceFuture = usageSummary({ since: Date.now() + 60_000 })
check('L-9 usageSummary({since}) 过滤生效', sinceFuture.calls === 0)

check(
  'L-9 listUsage({purpose}) 过滤生效',
  listUsage({ purpose: 'title' }).records.length === 1,
  `records=${listUsage({ purpose: 'title' }).records.length}`,
)

const failedRecord = recordLlmCall({
  purpose: 'subagent',
  provider: 'openai',
  model: 'gpt-4o',
  usage: undefined,
  ok: false,
})
check('L-9 失败调用也落账（ok:false）', failedRecord.ok === false && failedRecord.total === 0)

const unpricedRecord = recordLlmCall({
  purpose: 'compare',
  provider: 'openai',
  model: 'model-from-2099',
  usage: { prompt_tokens: 5000, completion_tokens: 500 },
})
check('L-9 未定价调用标记 priced=false', unpricedRecord.priced === false)
check(
  'L-9 usageSummary 统计 unpricedCalls',
  usageSummary().unpricedCalls >= 1,
  `unpricedCalls=${usageSummary().unpricedCalls}`,
)

// ---------------------------------------------------------------- X-4：输入 + 输出

const x4 = recordLlmCall({
  purpose: 'chat',
  provider: 'openai',
  model: 'gpt-4o',
  usage: { prompt_tokens: 40_000, completion_tokens: 800 },
})
check('X-4 记录同时保留输入与输出', x4.inputTokens === 40_000 && x4.outputTokens === 800)
check(
  'X-4 汇总的输入 token 不丢（旧实现只累加 output）',
  usageSummary().totalInputTokens >= 40_000,
  `totalInputTokens=${usageSummary().totalInputTokens}`,
)

// ---------------------------------------------------------------- 落盘：append 而非全量重写

const usageFile = path.join(dataDir, 'usage.jsonl')
const beforeAppend = fs.existsSync(usageFile) ? fs.statSync(usageFile).size : 0
const countBefore = usageRecordCount()
recordLlmCall({ purpose: 'chat', provider: 'openai', model: 'gpt-4o', usage: { prompt_tokens: 10, completion_tokens: 1 } })
const afterAppend = fs.statSync(usageFile).size
check('落盘：新增一条后文件增长', afterAppend > beforeAppend, `${beforeAppend} → ${afterAppend}`)
check('落盘：内存记录数同步 +1', usageRecordCount() === countBefore + 1, `${countBefore} → ${usageRecordCount()}`)
const tailLine = fs.readFileSync(usageFile, 'utf8').trimEnd().split('\n').pop() ?? ''
check('落盘：最后一行是完整 JSON（append 未撕裂）', (() => {
  try {
    JSON.parse(tailLine)
    return true
  } catch {
    return false
  }
})(), tailLine.slice(0, 80))
check('落盘：文件以换行结尾（下一条能另起一行）', fs.readFileSync(usageFile, 'utf8').endsWith('\n'))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.ok ? '' : `  — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)