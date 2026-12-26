/**
 * L-11 流式预算硬停验证：
 * ① mock executor 累计成本在第 3 步流内越线，越线 usage 之后的 chunk 不再被消费、controller 在循环内 abort；
 * ② turn/end 带 error.code === 'BUDGET_EXCEEDED'；
 * ③ 95% 软提醒出现且只出现一次；
 * ④ 子智能体运行期间超成本配额被主动取消并返回 budget.exceeded=true。
 * 用法（先 `npm run build:server`）：node server/scripts/verify-llm-budget.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-llm-budget-'))
process.env.WEXORA_SERVER_DATA = tmp
process.env.WEXORA_INSTRUCTION_USER_FILE = path.join(tmp, 'no-user-instructions.md')

const { SessionService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'sessions.js')).href)
const { SubagentService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'subagents.js')).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitIdle(sessions, sessionId, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = sessions.list().items.find((item) => item.sessionId === sessionId)
    if (record === undefined || record.running !== true) {
      // cancel 会立即把 running 置 false，回合收尾是异步的，再给它一小段收尾时间
      await sleep(150)
      return
    }
    await sleep(30)
  }
  throw new Error('等待回合结束超时')
}

try {
  // gpt-4o 定价：input $2.5/M，output $10/M。
  let step = 0
  let afterOverBudgetYieldReached = false
  let signalAbortedInFinally = false
  const executor = {
    async *chatStream(req) {
      step += 1
      const myStep = step
      try {
        if (myStep === 1) {
          yield { type: 'text-delta', index: 0, text: '第一步' }
          yield { type: 'usage', usage: { prompt_tokens: 0, completion_tokens: 4000 } } // $0.04
          yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'noop', arguments: '{}' } }
          return
        }
        if (myStep === 2) {
          yield { type: 'text-delta', index: 0, text: '第二步' }
          yield { type: 'usage', usage: { prompt_tokens: 0, completion_tokens: 5600 } } // +$0.056 = $0.096 (96%)
          yield { type: 'usage', usage: { prompt_tokens: 0, completion_tokens: 100 } } // +$0.001 = $0.097 (97%) 不再发软提醒
          yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_2', name: 'noop', arguments: '{}' } }
          return
        }
        if (myStep === 3) {
          yield { type: 'text-delta', index: 0, text: '第三步已输出半截' }
          yield { type: 'usage', usage: { prompt_tokens: 0, completion_tokens: 500 } } // +$0.005 = $0.102 >= $0.1 越线
          afterOverBudgetYieldReached = true
          yield { type: 'text-delta', index: 0, text: 'BUDGET_TRAILING_SHOULD_NOT_APPEAR' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '第四步不应执行' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } finally {
        if (myStep === 3) signalAbortedInFinally = req.signal?.aborted === true
      }
    },
  }
  const sessions = new SessionService(executor, {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    tools: { run: async () => ({ content: 'ok' }) },
    toolList: () => [{ name: 'noop', description: 'noop', inputSchema: { type: 'object' } }],
  })
  const sid = sessions.create({ title: 'L-11 预算验证' }).sessionId
  sessions.selectModel(sid, 'openai', 'gpt-4o')
  sessions.setBudget(sid, 0, 0.1)
  await sessions.prompt(sid, { content: [{ type: 'text', text: '开始' }] })
  await waitIdle(sessions, sid)

  const hist = sessions.history(sid, { limit: 500 })
  const events = hist.events.map((item) => item.event)
  const turnEnd = [...events].reverse().find((event) => event.type === 'turn/end')
  const softWarns = events.filter((event) => event.type === 'assistant/chunk' && event.data?.budgetSoftWarn === true)
  const allText = JSON.stringify(events)

  check('① 第 3 步 usage 越线后在 chunk 循环内立即中止（未消费后续 chunk、无第 4 步）', step === 3 && !afterOverBudgetYieldReached && signalAbortedInFinally && !allText.includes('BUDGET_TRAILING_SHOULD_NOT_APPEAR') && !allText.includes('第四步不应执行'), JSON.stringify({ step, afterOverBudgetYieldReached, signalAbortedInFinally }))
  check('① 预算硬停前已输出的半截正文落 assistant/message', events.some((event) => event.type === 'assistant/message' && JSON.stringify(event.data).includes('第三步已输出半截')), '')
  check('② turn/end 带 error.code === BUDGET_EXCEEDED', turnEnd?.data?.error?.code === 'BUDGET_EXCEEDED' || turnEnd?.data?.reason?.error?.code === 'BUDGET_EXCEEDED', JSON.stringify(turnEnd?.data))
  check('③ 95% 软提醒出现过且只出现一次', softWarns.length === 1, `softWarns=${softWarns.length}`)

  // ④ 子智能体运行期间超预算主动取消（不跑完长 sleep）
  const subExecutor = {
    async *chatStream(req) {
      yield { type: 'usage', usage: { prompt_tokens: 0, completion_tokens: 10_000 } } // $0.1 > maxCostUsd 0.05
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c1', name: 'noop', arguments: '{}' } }
      // 挂起等待取消，模拟还在烧 token 的长流
      for (let i = 0; i < 40; i += 1) {
        if (req.signal?.aborted) break
        await sleep(50)
      }
      if (req.signal?.aborted) throw new Error('aborted by session cancel')
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const subSessions = new SessionService(subExecutor, {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    tools: { run: async () => ({ content: 'ok' }) },
    toolList: () => [{ name: 'noop', description: 'noop', inputSchema: { type: 'object' } }],
  })
  const parent = subSessions.create({ title: '父会话' }).sessionId
  const subagents = new SubagentService(subSessions)
  try {
    const t0 = Date.now()
    const res = await subagents.runAndWait(parent, '烧钱子任务', {
      selection: { provider: 'openai', model: 'gpt-4o' },
      maxCostUsd: 0.05,
      inheritBudget: false,
      timeoutMs: 15_000,
    })
    const elapsed = Date.now() - t0
    check('④ 子智能体运行中成本超限被主动取消且 budget.exceeded=true', res.status === 'error' && res.budget?.exceeded === true && elapsed < 5_000, JSON.stringify({ status: res.status, elapsed, budget: res.budget }))
  } finally {
    subagents.dispose()
  }
} catch (error) {
  check('执行未抛异常', false, error?.stack ?? String(error))
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
