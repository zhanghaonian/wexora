/**
 * X-1 / X-5 回归：回合内压缩必须落库并重算占用。
 *
 * 对应 `docs/OPTIMIZATION-POINTS.md`：
 *   X-1（P0）：回合内压缩的摘要不落库 —— 旧消息裁掉了、摘要也丢了。
 *   X-5（P1）：上下文占用环在回合内压缩后不重算 —— 压缩已把 60K 降到 8K，
 *              占用环要等回合结束才动。
 *
 * 构造方式：小窗口 + 一次超大工具结果，逼出**回合内**（`step > 1`）压缩；
 * 再开第二轮，断言摘要仍在、且 `llmMessages[0]` 以 `# 历史摘要` 开头。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-compact-persist.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER_ROOT, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-compact-persist-'))
process.env.WEXORA_SERVER_DATA = dataDir
fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true })

const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { estimateTokens } = await import(moduleURL('dist/services/contextBudget.js'))

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

// 窗口与压缩线。窗口故意很小，让一次工具结果就能把上下文顶过 compactAt。
//
// 注意 `MAX_TOOL_RESULT_CHARS = 24_000`（`trimToolResult`）：回灌给模型的
// 工具结果最多 24K 字符 ≈ 6K token。所以 compactAt 必须落在
// 「回合开头占用（≈4K）」和「回合开头 + 6K」之间，否则触发不了回合内压缩。
const WINDOW = 10_000
const COMPACT_AT = Math.floor(WINDOW * 0.8) // 8_000

// 摘要标记：4 个汉字 + 一段 ASCII，确保 estimateTokens ≈ 150，
// 与「压缩前几千 token」拉开两个数量级，断言才有区分度。
const SUMMARY_MARKER = `回合内摘要标记：${'x'.repeat(500)}`

/** 工具结果体积：12_000 token（48_000 个 ASCII 字符 = 1 token / 4 字符）。 */
const TOOL_RESULT = 'y'.repeat(48_000)

const snapshots = []
let call = 0
let service

const executor = {
  async *chatStream(request) {
    call += 1
    // 执行器拿不到 sessionId 参数，但 P1-5 的缓存键就是会话 id。
    const sessionIdOfCall = String(request.cacheKey ?? '')
    const summaryIndex = request.messages.findIndex(
      (message) => message.role === 'system' && String(message.content).startsWith('# 历史摘要'),
    )
    snapshots.push({
      call,
      sessionId: sessionIdOfCall,
      // 摘要消息在 messages 里的下标：0 = 没有独立 system 提示，1 = 紧跟其后。
      summaryIndex,
      // messages[0] 通常是内置 system 提示，摘要在它后面；两条都记下来便于断言。
      first: String(request.messages[0]?.content ?? ''),
      usedTokens: service?.contextUsage(sessionIdOfCall)?.usedTokens,
    })
    if (call === 2) {
      // 第 2 次调用 = 第 2 轮的第 1 步：请求一个大工具结果。
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '读取大文件' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '读取大文件' } }
      yield {
        type: 'tool-call-delta',
        index: 1,
        id: 'call-big',
        name: 'read_file',
        argumentsDelta: '{"path":"big.txt"}',
      }
      yield {
        type: 'block-end',
        index: 1,
        block: { type: 'tool-call', id: 'call-big', name: 'read_file', arguments: '{"path":"big.txt"}' },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const text = `第 ${call} 次模型调用完成`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { input_tokens: 100, output_tokens: 8 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const summarizeCalls = []
service = new SessionService(executor, {
  toolList: () => [{ name: 'read_file', description: '读文件', inputSchema: { type: 'object' } }],
  agentPreset: () => undefined,
  skillsPrompt: () => '',
  memoryPrompt: () => '',
  botPrompt: () => '',
  routeSelection: ({ primary }) => primary,
  // L-3：显式窗口。用户登记的窗口现在真的生效（此前只查内置目录）。
  modelWindow: () => WINDOW,
  summarize: async (_sessionId, messages) => {
    summarizeCalls.push(messages.length)
    return SUMMARY_MARKER
  },
  tools: {
    run: async () => ({ content: TOOL_RESULT, isError: false }),
  },
})

async function waitForIdle(sessionId, timeoutMs = 20_000) {
  return waitForIdleOn(service, sessionId, timeoutMs)
}

/** 通用版：等待某个 SessionService 的会话跑完一个回合。 */
async function waitForIdleOn(instance, sessionId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = instance.record(sessionId)
    if (record.running === true || record.events.some((event) => event.type === 'turn/start')) break
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  while (Date.now() < deadline) {
    if (instance.record(sessionId).running !== true) return instance.record(sessionId)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('session did not become idle')
}

const { sessionId } = service.create({ title: 'compact-persist' })
const big = (char) => char.repeat(8_000) // ≈ 2_000 token

// ---- 第 1 轮：铺一段正常历史（不触发压缩）
await service.prompt(sessionId, {
  content: [{ type: 'text', text: `${big('a')}\n第一轮` }],
  provider: 'test',
  model: 'test',
})
await waitForIdle(sessionId)

// ---- 第 2 轮：第 1 步要工具结果，第 2 步应触发回合内压缩
await service.prompt(sessionId, {
  content: [{ type: 'text', text: `${big('b')}\n第二轮` }],
  provider: 'test',
  model: 'test',
})
const record = await waitForIdle(sessionId)

// ---- 第 3 轮：断言摘要跨轮仍在，且进入上下文首位
await service.prompt(sessionId, {
  content: [{ type: 'text', text: '第三轮' }],
  provider: 'test',
  model: 'test',
})
await waitForIdle(sessionId)

// ---------------------------------------------------------------- X-1：摘要落库

const compactEvents = record.events.filter(
  (event) => event.type === 'session/compact' && event.data?.automatic === true,
)
check('回合内压缩确实发生了（session/compact + automatic）', compactEvents.length >= 1, `events=${compactEvents.length}`)
check('回合内压缩真的裁剪了历史', (compactEvents[0]?.data?.dropped ?? 0) > 0, `dropped=${compactEvents[0]?.data?.dropped}`)

check('X-1 回合内压缩后 record.historySummary 非空', (record.historySummary ?? '').length > 0, `len=${(record.historySummary ?? '').length}`)
check('X-1 落库的正是本轮生成的摘要', (record.historySummary ?? '').includes('回合内摘要标记'), record.historySummary?.slice(0, 40))

// 摘要文件本身也要能读回来 —— 重启后（新 SessionService 读同一份落盘数据）摘要不能丢。
const reloaded = new SessionService(executor, { toolList: () => [], agentPreset: () => undefined, skillsPrompt: () => '' })
check(
  'X-1 摘要跨进程重启仍在（落盘而非只在内存）',
  (reloaded.record(sessionId).historySummary ?? '').includes('回合内摘要标记'),
  `len=${(reloaded.record(sessionId).historySummary ?? '').length}`,
)

// ---------------------------------------------------------------- M4：摘要进入下一轮上下文

const thirdRound = snapshots.find((item) => item.call === 4) // 第 3 轮的模型调用
check(
  'M4 下一轮上下文里带「# 历史摘要」',
  (thirdRound?.summaryIndex ?? -1) >= 0,
  `summaryIndex=${thirdRound?.summaryIndex}`,
)
check(
  'M4 摘要消息紧贴系统提示之后（不被塞到历史中间）',
  (thirdRound?.summaryIndex ?? -1) <= 1,
  `summaryIndex=${thirdRound?.summaryIndex}`,
)

// ---------------------------------------------------------------- X-5：回合内重算占用

// 第 3 次调用是第 2 轮的第 2 步 —— 就在回合内压缩之后、同一个回合内。
// 没有 X-5 时，这里的 usedTokens 还是「回合开头算的那次」（≈4_000+）；
// 有 X-5 时它已经被换成摘要的体积（≈150）。
const afterCompact = snapshots.find((item) => item.call === 3)
const turnStart = snapshots.find((item) => item.call === 2)
check('X-5 回合内压缩后同一回合内重算占用', afterCompact?.usedTokens !== undefined)
check(
  'X-5 压缩后的占用是摘要量级（不是压缩前的量级）',
  (afterCompact?.usedTokens ?? Number.POSITIVE_INFINITY) < 1_000,
  `turnStart=${turnStart?.usedTokens} afterCompact=${afterCompact?.usedTokens}`,
)
check(
  'X-5 确实比回合开头的占用小了一个量级',
  (afterCompact?.usedTokens ?? 0) * 5 < (turnStart?.usedTokens ?? Number.POSITIVE_INFINITY),
  `turnStart=${turnStart?.usedTokens} afterCompact=${afterCompact?.usedTokens}`,
)

// ---------------------------------------------------------------- 摘要调用次数与窗口生效

check('回合内压缩调用了 summarize', summarizeCalls.length >= 1, `calls=${summarizeCalls.length}`)
check(
  'L-3 用户登记的窗口生效（compactAt = 10K 窗口 × 0.8 = 8_000，不是内置 128K 的 102_400）',
  COMPACT_AT === 8_000 && compactEvents.length >= 1,
  `compactAt=${COMPACT_AT} toolResultChars=${TOOL_RESULT.length}`,
)

// ---------------------------------------------------------------- L-7：上游说「上下文超限」时压缩后重试

/**
 * 上游用 400 表达「prompt 太长」。旧实现把 `code` 写成 `http-400`，
 * 语义在 `finish.reason.code` 上丢失，于是「压缩后重试」这条唯一正确路径
 * 永远走不到 —— 长对话跑到十几步必撞这堵墙，然后整个回合报错。
 *
 * 这里用伪造执行器直接返回 `code:'context-overflow'` 的 finish 块，
 * 验证服务层确实会就地压缩并重试一次。
 */
function overflowService({ overflowTimes }) {
  const calls = []
  // 第 1 次调用用来铺历史（必须成功），超限从第 2 次开始，便于精确定位。
  const overflowFrom = 2
  const overflowUntil = overflowFrom + overflowTimes - 1
  let overflowed = 0
  let attempt = 0
  const instance = new SessionService(
    {
      async *chatStream() {
        attempt += 1
        calls.push(attempt)
        if (attempt >= overflowFrom && attempt <= overflowUntil) {
          overflowed += 1
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              code: 'context-overflow',
              message: 'context_length_exceeded: prompt is too long',
            },
          }
          return
        }
        const text = '压缩后重试成功'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { input_tokens: 10, output_tokens: 5 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    {
      toolList: () => [],
      agentPreset: () => undefined,
      skillsPrompt: () => '',
      memoryPrompt: () => '',
      botPrompt: () => '',
      routeSelection: ({ primary }) => primary,
      modelWindow: () => WINDOW,
      summarize: async () => `超限压缩摘要：${'z'.repeat(200)}`,
      tools: { run: async () => ({ content: 'ok', isError: false }) },
    },
  )
  return { instance, calls, overflowCount: () => overflowed }
}

// 用例 A：第一次超限 → 压缩 → 第二次成功。
{
  const { instance, calls, overflowCount } = overflowService({ overflowTimes: 1 })
  const { sessionId } = instance.create({ title: 'overflow-retry' })
  const filler = 'q'.repeat(8_000) // ≈ 2_000 token，保证 prepareHistory 有东西可丢
  await instance.prompt(sessionId, {
    content: [{ type: 'text', text: `${filler}\n第一轮` }],
    provider: 'test',
    model: 'test',
  })
  await waitForIdleOn(instance, sessionId)
  await instance.prompt(sessionId, {
    content: [{ type: 'text', text: `${filler}\n第二轮` }],
    provider: 'test',
    model: 'test',
  })
  const record = await waitForIdleOn(instance, sessionId)
  const endReason = record.events.filter((event) => event.type === 'turn/end').pop()?.data?.reason
  const compacted = record.events.some((event) => event.type === 'session/compact' && event.data?.automatic === true)

  check('L-7 上下文超限后压缩并重试（不再直接报错）', overflowCount() === 1 && calls.length === 3, `overflowed=${overflowCount()} calls=${calls.length}`)
  check('L-7 超限重试后回合以 completed 收束', endReason?.kind === 'completed', `kind=${endReason?.kind}`)
  check('L-7 超限重试前真的做了一次自动压缩', compacted)
  check(
    'L-7 压缩后的摘要落库（沿用 X-1 的落盘路径）',
    (record.historySummary ?? '').includes('超限压缩摘要'),
    `len=${(record.historySummary ?? '').length}`,
  )
}

// 用例 B：连续超限两次 → 只重试一次，不能无限循环。
{
  const { instance, calls, overflowCount } = overflowService({ overflowTimes: 5 })
  const { sessionId } = instance.create({ title: 'overflow-guard' })
  const filler = 'r'.repeat(8_000)
  await instance.prompt(sessionId, {
    content: [{ type: 'text', text: `${filler}\n第一轮` }],
    provider: 'test',
    model: 'test',
  })
  await waitForIdleOn(instance, sessionId)
  await instance.prompt(sessionId, {
    content: [{ type: 'text', text: `${filler}\n第二轮` }],
    provider: 'test',
    model: 'test',
  })
  const record = await waitForIdleOn(instance, sessionId)
  const endReason = record.events.filter((event) => event.type === 'turn/end').pop()?.data?.reason

  check('L-7 整回合只重试一次（第二次超限直接收束，不死循环）', overflowCount() === 2 && calls.length === 3, `overflowed=${overflowCount()} calls=${calls.length}`)
  check('L-7 二次超限后回合以 error 收束', endReason?.kind === 'error', `kind=${endReason?.kind}`)
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)