import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { eventBus } from '../src/services/events.js'
import type { LlmChunk, LlmMessage, SessionEnhancements } from '../src/services/sessions.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-q-nb-'))
process.env.WEXORA_SERVER_DATA = tmpRoot

const { QuestionService, QUESTION_TOOL, questionService, formatDeferredAnswerMessage } = await import(
  '../src/services/questions.js'
)
const { needsMeMethods } = await import('../src/methods/needsMe.js')

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

const createdRpcIds: string[] = []
afterEach(() => {
  for (const rpcId of createdRpcIds.splice(0)) questionService.skip(rpcId)
  questionService.cancel('s-tool')
  delete process.env.WEXORA_QUESTION_GRACE_MS
})

function trackSingleton(sid: string): string {
  const row = questionService.allPendingQuestions().filter((q) => q.sessionId === sid).at(-1)
  if (row === undefined) throw new Error('expected pending question')
  createdRpcIds.push(row.rpcId)
  return row.rpcId
}

function answerFor(sessionId: string, id: string, selected: string[], custom?: string) {
  return {
    ok: true as const,
    value: {
      sessionId,
      answer: { answers: [{ id, selected, ...(custom === undefined ? {} : { custom }) }] },
    },
  }
}

function invoke(fn: unknown, payload: unknown): Promise<any> {
  return (fn as (p: unknown) => Promise<any>)(payload)
}

const SAMPLE_Q = [{ id: 'q1', question: '选择部署区域？', options: [{ label: '华东-上海' }, { label: '华南-深圳' }] }]

describe('B3：QuestionService 非阻塞提问语义', () => {
  it('前台宽限内作答：直接回给工具循环并发 answered resolved，未决登记清除', async () => {
    const qs = new QuestionService()
    const frames: Array<{ method: string; rpcId?: string; payload: any }> = []
    const unsub = eventBus.subscribe('mux', (frame) => {
      if (frame.method.startsWith('question/')) frames.push(frame as never)
    })
    try {
      const p = qs.askForTool('s1', SAMPLE_Q, { graceMs: 5_000 })
      const rpcId = qs.allPendingQuestions()[0]!.rpcId
      expect(frames.some((f) => f.method === 'question/requested' && f.rpcId === rpcId)).toBe(true)
      const receipt = qs.respond({ rpcId, result: answerFor('s1', 'q1', ['华南-深圳']) })
      expect(receipt.accepted).toBe(true)
      const outcome = await p
      expect(outcome.kind).toBe('answered')
      if (outcome.kind === 'answered') expect(outcome.answer.answers[0]?.selected).toEqual(['华南-深圳'])
      expect(qs.isPending(rpcId)).toBe(false)
      expect(frames.some((f) => f.method === 'question/resolved' && f.payload.outcome === 'answered')).toBe(true)
    } finally {
      unsub()
    }
  })

  it('宽限超时自动转后台：工具立即带 deferred 继续，卡片保留；稍后作答投递 answerSink', async () => {
    const qs = new QuestionService()
    const frames: string[] = []
    const unsub = eventBus.subscribe('mux', (frame) => {
      if (frame.method === 'question/resolved') frames.push(String(frame.payload))
    })
    const delivered: Array<{ sessionId: string; text: string }> = []
    qs.setAnswerSink((sessionId, text) => delivered.push({ sessionId, text }))
    try {
      const start = Date.now()
      const outcome = await qs.askForTool('s2', SAMPLE_Q, { graceMs: 30 })
      expect(Date.now() - start).toBeLessThan(1_000)
      expect(outcome.kind).toBe('deferred')
      // 关键：卡片没有关闭！仍在 pending，且标记为后台待答。
      const row = qs.allPendingQuestions()[0]!
      expect(row.detached).toBe(true)
      expect(qs.isPending(row.rpcId)).toBe(true)
      expect(frames).toHaveLength(0)

      // 用户稍后作答：不再回给早已结束的工具 Promise，而是作为会话补充消息投递。
      const receipt = qs.respond({
        rpcId: row.rpcId,
        result: answerFor('s2', 'q1', [], '优先华东-上海靠近数据库'),
      })
      expect(receipt.accepted).toBe(true)
      expect(qs.isPending(row.rpcId)).toBe(false)
      expect(delivered).toHaveLength(1)
      expect(delivered[0]?.sessionId).toBe('s2')
      expect(delivered[0]?.text).toContain('选择部署区域？')
      expect(delivered[0]?.text).toContain('优先华东-上海靠近数据库')
    } finally {
      unsub()
    }
  })

  it('plan-review 意图保持严格阻塞，绝不超时自动跳过计划审批', async () => {
    const qs = new QuestionService()
    const planQ = [
      {
        id: 'p1',
        question: '批准该计划？',
        detail: '1. 改 A\n2. 改 B',
        options: [{ label: '批准' }, { label: '拒绝' }],
        intent: { kind: 'plan-review' as const, approve: '批准' },
      },
    ]
    let settled = false
    const p = qs.askForTool('s3', planQ, { graceMs: 20 }).then((out) => {
      settled = true
      return out
    })
    await new Promise((r) => setTimeout(r, 70))
    expect(settled).toBe(false)
    const rpcId = qs.allPendingQuestions()[0]!.rpcId
    qs.respond({ rpcId, result: answerFor('s3', 'p1', ['批准']) })
    const outcome = await p
    expect(outcome.kind).toBe('answered')
  })

  it('QUESTION_TOOL 对 Skip all 与 deferred 都返回非错误结果，绝不以 isError 中断任务', async () => {
    process.env.WEXORA_QUESTION_GRACE_MS = '25'
    const deferredRes = await QUESTION_TOOL.run!({ session_id: 's-tool', questions: SAMPLE_Q } as never, {} as never)
    expect(deferredRes.isError).toBeFalsy()
    expect((deferredRes.output as { status?: string })?.status).toBe('deferred')
    expect(deferredRes.content).toContain('继续')

    const skipPromise = QUESTION_TOOL.run!({ session_id: 's-tool', questions: SAMPLE_Q } as never, {} as never)
    const pending = questionService.allPendingQuestions().filter((q) => q.sessionId === 's-tool').at(-1)!
    createdRpcIds.push(pending.rpcId)
    questionService.skip(pending.rpcId)
    const skipRes = await skipPromise
    expect(skipRes.isError).toBeFalsy()
    expect((skipRes.output as { status?: string })?.status).toBe('skipped')
  })

  it('needsMe.list 跨会话聚合提问与审批并按时间排序；question.defer / question.skip RPC 生效', async () => {
    const qsStart = Date.now() - 5_000
    const fakeSessions = {
      list: () => ({
        items: [
          { sessionId: 'sa', projections: { asOfSeq: 0, values: { title: '会话 Alpha' } } },
          { sessionId: 'sb', projections: { asOfSeq: 0, values: { title: '会话 Beta' } } },
        ],
      }),
    }
    const fakePlans = {
      pendingApprovals: (sid: string) =>
        sid === 'sa'
          ? [
              {
                approvalId: 'ap-1',
                sessionId: 'sa',
                toolName: 'run_command',
                target: 'rm -rf build',
                risk: { risk: 'high' },
                rpcId: 'rpc-ap-1',
                createdAt: qsStart - 10_000,
              },
            ]
          : [],
    }
    const methods = needsMeMethods({ sessions: fakeSessions as never, plans: fakePlans })
    const toolPromise = questionService.askForTool('sb', SAMPLE_Q, { graceMs: 60_000 })
    const rpcId = trackSingleton('sb')

    // defer 立即释放工具 Promise（不等 60s），但 needsMe 里仍保留且 detached=true。
    const deferRes = await invoke(methods['question.defer'], { rpcId })
    expect(deferRes.accepted).toBe(true)
    expect((await toolPromise).kind).toBe('deferred')

    const listRes = await invoke(methods['needsMe.list'], {})
    expect(listRes.total).toBe(2)
    expect(listRes.items[0].kind).toBe('approval')
    expect(listRes.items[0].sessionTitle).toBe('会话 Alpha')
    expect(listRes.items[1].kind).toBe('question')
    expect(listRes.items[1].sessionTitle).toBe('会话 Beta')
    expect(listRes.items[1].detached).toBe(true)

    // Skip all 后提问从收件箱与 pending 同时消失。
    const skipRes = await invoke(methods['question.skip'], { sessionId: 'sb', rpcId })
    expect(skipRes.accepted).toBe(true)
    const listAfter = await invoke(methods['needsMe.list'], {})
    expect(listAfter.items.some((i: { kind: string }) => i.kind === 'question')).toBe(false)
  })
})

describe('B3：后台答案投递回会话（SessionService.deliverExternalAnswer）', () => {
  it('运行中投递走工具边界插话；空闲投递直接开启新回合', async () => {
    const caseDir = fs.mkdtempSync(path.join(tmpRoot, 'deliver-'))
    process.env.WEXORA_SERVER_DATA = caseDir
    const { SessionService } = await import('../src/services/sessions.js')

    let releaseGate!: (value: string) => void
    const gatePromise = new Promise<string>((r) => {
      releaseGate = r
    })
    let toolStarted = false
    const llmCalls: LlmMessage[][] = []
    const executor = {
      async *chatStream(req: { messages: LlmMessage[] }) {
        llmCalls.push(req.messages.map((m) => ({ ...m })))
        if (llmCalls.length === 1) {
          const block = { type: 'tool-call' as const, id: 'c1', name: 'run_command', arguments: '{"command":"sleep"}' }
          yield { type: 'block-start', index: 0, blockType: 'tool-call' } as LlmChunk
          yield { type: 'block-end', index: 0, block } as LlmChunk
          yield { type: 'finish', reason: { kind: 'stop' } } as LlmChunk
        } else {
          yield { type: 'text-delta', index: 0, text: '收到，继续处理' } as LlmChunk
          yield { type: 'finish', reason: { kind: 'stop' } } as LlmChunk
        }
      },
    }
    const enhancements: SessionEnhancements = {
      skillsPrompt: () => '',
      agentPreset: () => undefined,
      toolList: () => [],
      tools: {
        run: async () => {
          toolStarted = true
          return { content: await gatePromise }
        },
      },
    }
    const sessions = new SessionService(executor as never, enhancements, () => ({ provider: 'test', model: 'm' }))
    const sid = sessions.create({ sessionId: 's-deliver-1', title: '投递测试' }).sessionId
    await sessions.prompt(sid, { mode: 'queue', content: [{ type: 'text', text: '先做别的独立工作' }] })
    for (let i = 0; i < 200 && !toolStarted; i += 1) await new Promise((r) => setTimeout(r, 10))
    expect(toolStarted).toBe(true)

    // 运行中：答案转插话缓冲，工具跑完后注入本轮上下文。
    sessions.deliverExternalAnswer(sid, '关于之前的提问，我稍后作答的选择如下：\n1. 选 A')
    expect(sessions.queueView(sid).items).toHaveLength(0)
    releaseGate('TOOL_OK')
    for (let i = 0; i < 300; i += 1) {
      const rec = (sessions as unknown as { record: (id: string) => { running: boolean; events: Array<{ type: string }> } }).record(sid)
      if (!rec.running && rec.events.filter((e) => e.type === 'turn/end').length >= 1) break
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(llmCalls).toHaveLength(2)
    expect(llmCalls[1]!.some((m) => m.role === 'user' && m.content.includes('我稍后作答的选择如下'))).toBe(true)

    // 空闲后再次投递：开启下一轮并送达模型。
    sessions.deliverExternalAnswer(sid, '空闲时的补充回答：按方案二执行')
    for (let i = 0; i < 300 && llmCalls.length < 3; i += 1) await new Promise((r) => setTimeout(r, 15))
    expect(llmCalls.length).toBeGreaterThanOrEqual(3)
    expect(llmCalls[2]!.some((m) => m.role === 'user' && m.content.includes('按方案二执行'))).toBe(true)

    expect(formatDeferredAnswerMessage(SAMPLE_Q, { answers: [{ id: 'q1', selected: ['华东-上海'] }] })).toContain('华东-上海')
    process.env.WEXORA_SERVER_DATA = tmpRoot
  })
})
