import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LlmChunk, LlmMessage, SessionEnhancements, SessionService as SessionServiceType } from '../src/services/sessions.js'

// 模块加载前就指向独立临时目录，避免导入链路里任何模块级存储读写真实用户数据。
const fileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-steer-suite-'))
process.env.WEXORA_SERVER_DATA = fileRoot

const { SessionService } = await import('../src/services/sessions.js')

let caseDir = ''
let service: SessionServiceType | undefined

beforeEach(() => {
  caseDir = fs.mkdtempSync(path.join(fileRoot, 'case-'))
  process.env.WEXORA_SERVER_DATA = caseDir
})

afterEach(async () => {
  const s = service as unknown as { running?: Map<string, AbortController> } | undefined
  s?.running?.forEach((controller) => controller.abort())
  service = undefined
  try {
    fs.rmSync(caseDir, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响断言 */
  }
})

afterAll(() => {
  try {
    fs.rmSync(fileRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function waitFor(cond: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 15))
  }
}

interface Harness {
  sessions: SessionServiceType
  sid: string
  llmCalls: LlmMessage[][]
  llmSignalAborted: boolean[]
  record: () => {
    running: boolean
    events: Array<{ seq: number; type: string; data: Record<string, unknown>; turn?: number }>
    messages: Array<{ role: string; content: string }>
  }
  queueFrame: () => Array<{ id: string; placement: string; message: { id: string; content: Array<Record<string, unknown>> } }>
}

function createHarness(
  chatStream: (req: { messages: LlmMessage[]; signal?: AbortSignal; step: number }) => AsyncGenerator<LlmChunk>,
  toolsRun?: SessionEnhancements['tools']['run'],
): Harness {
  const stepCounter = { step: 0 }
  const llmCalls: LlmMessage[][] = []
  const llmSignalAborted: boolean[] = []
  const executor = {
    async *chatStream(req: { messages: LlmMessage[]; signal?: AbortSignal }) {
      stepCounter.step += 1
      llmCalls.push(req.messages.map((m) => ({ ...m })))
      llmSignalAborted.push(Boolean(req.signal?.aborted))
      yield* chatStream({ ...req, step: stepCounter.step })
    },
  }
  const enhancements: SessionEnhancements = {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    toolList: () => [{ name: 'run_command', description: '执行命令', inputSchema: { type: 'object' } }],
    tools: {
      run: toolsRun ?? (async () => ({ content: 'OK' })),
    },
  }
  const sessions = new SessionService(executor as never, enhancements, () => ({
    provider: 'test',
    model: 'test-model',
  }))
  service = sessions
  const sid = sessions.create({ sessionId: `s-${Math.random().toString(36).slice(2, 9)}`, title: 'B1 测试' }).sessionId
  return {
    sessions,
    sid,
    llmCalls,
    llmSignalAborted,
    record: () => (sessions as unknown as { record: (id: string) => ReturnType<Harness['record']> }).record(sid),
    queueFrame: () =>
      (
        sessions as unknown as {
          queueFrame: (id: string) => { items: Array<{ id: string; placement: string; message: { id: string; content: Array<Record<string, unknown>> } }> }
        }
      ).queueFrame(sid).items,
  }
}

function toolCallChunks(id: string, command: string): LlmChunk[] {
  const block = { type: 'tool-call' as const, id, name: 'run_command', arguments: JSON.stringify({ command }) }
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'block-end', index: 0, block },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function textChunks(text: string): LlmChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function turnEndReasons(h: Harness): string[] {
  return h
    .record()
    .events.filter((e) => e.type === 'turn/end')
    .map((e) => String((e.data.reason as { kind?: string } | undefined)?.kind))
}

describe('B1：Queue 与 Steer 分离（工具边界插话）', () => {
  it('Ctrl+Enter 插话不打断慢命令，在全部 tool result 回灌后注入并以同 id 气泡交接', async () => {
    const toolGate = deferred<string>()
    const toolStarted = deferred()
    let toolFinished = false
    const h = createHarness(
      async function* (req) {
        if (req.step === 1) {
          yield* toolCallChunks('call-1', 'sleep 30')
        } else {
          yield* textChunks('已结合插话完成')
        }
      },
      async () => {
        toolStarted.resolve()
        const out = await toolGate.promise
        toolFinished = true
        return { content: out }
      },
    )

    await h.sessions.prompt(h.sid, { mode: 'queue', content: [{ type: 'text', text: '先跑慢命令' }] })
    await toolStarted.promise

    const res = await h.sessions.prompt(h.sid, {
      mode: 'steer',
      content: [{ type: 'text', text: '补充要求：顺便统计耗时' }],
    })
    expect(res.accepted).toBe(true)
    expect(res.steered).toBe(true)

    // 正在跑的命令没有被取消，回合仍在运行，且插话尚未抢跑注入。
    expect(toolFinished).toBe(false)
    expect(h.record().running).toBe(true)
    expect(h.llmSignalAborted).toEqual([false])
    expect(h.record().events.filter((e) => e.type === 'user/message')).toHaveLength(1)

    // 官方 session/queue 快照：插话项 placement='steering'，消息 id 已确定。
    const frameBefore = h.queueFrame()
    expect(frameBefore).toHaveLength(1)
    expect(frameBefore[0]?.placement).toBe('steering')
    const transientMessageId = frameBefore[0]?.message.id
    expect(typeof transientMessageId).toBe('string')

    toolGate.resolve('SLOW_CMD_FINISHED_OK')
    await waitFor(() => h.record().events.some((e) => e.type === 'turn/end'))

    expect(turnEndReasons(h)).toEqual(['completed'])
    expect(h.llmSignalAborted.every((aborted) => !aborted)).toBe(true)
    expect(h.llmCalls).toHaveLength(2)

    // 第二次模型请求里：tool 结果在前，插话 user 消息紧随其后（绝不插在 tool_calls 与 tool 之间）。
    const secondMessages = h.llmCalls[1]!
    const toolIdx = secondMessages.findIndex((m) => m.role === 'tool' && m.content.includes('SLOW_CMD_FINISHED_OK'))
    const steerIdx = secondMessages.findIndex((m) => m.role === 'user' && m.content.includes('顺便统计耗时'))
    expect(toolIdx).toBeGreaterThan(0)
    expect(steerIdx).toBe(toolIdx + 1)
    const assistantToolCallIdx = secondMessages.findIndex((m) => (m.tool_calls ?? []).some((c) => c.id === 'call-1'))
    expect(assistantToolCallIdx).toBeGreaterThan(0)
    expect(toolIdx).toBe(assistantToolCallIdx + 1)

    // 持久 user/message 与待注入气泡 message.id 完全一致，且排在 tool/result 之后；
    // session/queue 快照已退役该 steering 项（客户端无缝交接、无空档无双气泡）。
    const userEvents = h.record().events.filter((e) => e.type === 'user/message')
    expect(userEvents).toHaveLength(2)
    expect(userEvents[1]?.data.id).toBe(transientMessageId)
    const toolResultSeq = h.record().events.find((e) => e.type === 'tool/result')!.seq
    expect(userEvents[1]!.seq).toBeGreaterThan(toolResultSeq)
    expect(h.queueFrame()).toHaveLength(0)
  })

  it('Queue 下一轮与 Steer 当前轮严格分流：queueSteer 不再 abort，也不触发失败暂停', async () => {
    const toolGate = deferred<string>()
    const toolStarted = deferred()
    const seenTurnsByTool: number[] = []
    const h = createHarness(
      async function* (req) {
        const isTurn2 = req.messages.some(
          (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Q1 下一轮任务'),
        ) && !req.messages.some((m) => m.role === 'tool')
        if (req.step === 1 || isTurn2) {
          yield* toolCallChunks(isTurn2 ? 'call-turn2' : 'call-1', isTurn2 ? 'quick-next' : 'sleep 30')
        } else {
          yield* textChunks(isTurn2 ? '下一轮完成' : '本轮含插话完成')
        }
      },
      async (_sid, _name, args) => {
        seenTurnsByTool.push(String(args.command).length)
        if (args.command === 'sleep 30') {
          toolStarted.resolve()
          return { content: await toolGate.promise }
        }
        return { content: 'QUICK_NEXT_DONE' }
      },
    )

    await h.sessions.prompt(h.sid, { mode: 'queue', content: [{ type: 'text', text: '主任务' }] })
    await toolStarted.promise

    const q1 = await h.sessions.prompt(h.sid, { mode: 'queue', content: [{ type: 'text', text: 'Q1 下一轮任务' }] })
    const q2 = await h.sessions.prompt(h.sid, { mode: 'queue', content: [{ type: 'text', text: 'Q2 插话到本轮' }] })
    expect(h.queueFrame().map((i) => i.placement)).toEqual(['queued', 'queued'])

    // 只插话 Q2（第二条），不打断当前回合。
    h.sessions.queueSteer(h.sid, q2.itemId!)
    expect(h.record().running).toBe(true)
    const placements = h.queueFrame().map((i) => i.placement).sort()
    expect(placements).toEqual(['queued', 'steering'])

    // 重复插话同一项（客户端乐观快照尚未刷新时的连点）：抛 queue-item-not-found 供客户端静默收敛。
    expect(() => h.sessions.queueSteer(h.sid, q2.itemId!)).toThrowError(
      expect.objectContaining({ code: 'queue-item-not-found' }) as unknown as Error,
    )

    toolGate.resolve('MAIN_TOOL_DONE')
    await waitFor(() => h.record().events.filter((e) => e.type === 'turn/end').length >= 2, 12_000)
    await waitFor(() => !h.record().running)

    const users = h.record().events.filter((e) => e.type === 'user/message')
    const q2Event = users.find((e) => JSON.stringify(e.data.content).includes('Q2 插话到本轮'))
    const q1Event = users.find((e) => JSON.stringify(e.data.content).includes('Q1 下一轮任务'))
    expect(q2Event).toBeDefined()
    expect(q1Event).toBeDefined()
    // Q2 注入在当前轮（turn 1），Q1 作为独立下一轮（turn 2）运行。
    const turnOfEvent = (seq: number): number => {
      const starts = h.record().events.filter((e) => e.type === 'turn/start' && e.seq <= seq)
      return Number(starts.at(-1)?.data.turn ?? 0)
    }
    expect(turnOfEvent(q2Event!.seq)).toBe(1)
    expect(turnOfEvent(q1Event!.seq)).toBe(2)
    expect(turnEndReasons(h)).toEqual(['completed', 'completed'])
    // 队列正常完成，没有因 steer 触发 turn-failed 暂停。
    expect(h.sessions.queueView(h.sid).paused).toBe(false)
    expect(q1.itemId).toBeTruthy()
  })

  it('模型写最终答复（无工具调用）期间到达的插话在本轮内继续回复，不漏到下一轮也不另开 turn', async () => {
    const finalGate = deferred()
    const finalStarted = deferred()
    const h = createHarness(async function* (req) {
      if (req.step === 1) {
        yield* toolCallChunks('call-a', 'step-one')
      } else if (req.step === 2) {
        finalStarted.resolve()
        await finalGate.promise
        yield* textChunks('模型原本准备给出的答复')
      } else {
        yield* textChunks('结合最后插话后的最终答复')
      }
    })

    await h.sessions.prompt(h.sid, { mode: 'queue', content: [{ type: 'text', text: '开始任务' }] })
    await finalStarted.promise

    await h.sessions.prompt(h.sid, {
      mode: 'steer',
      content: [{ type: 'text', text: '最后一分钟补充：换成英文总结' }],
    })
    expect(h.queueFrame().some((i) => i.placement === 'steering')).toBe(true)

    finalGate.resolve()
    await waitFor(() => h.record().events.some((e) => e.type === 'turn/end'))

    expect(turnEndReasons(h)).toEqual(['completed'])
    expect(h.llmCalls).toHaveLength(3)
    const thirdMsgs = h.llmCalls[2]!
    expect(thirdMsgs.some((m) => m.role === 'assistant' && m.content.includes('模型原本准备给出的答复'))).toBe(true)
    expect(thirdMsgs.at(-1)?.role).toBe('user')
    expect(thirdMsgs.at(-1)?.content).toContain('换成英文总结')
    expect(h.queueFrame()).toHaveLength(0)
  })

  it('用户主动停止回合时，尚未注入的插话转回暂停的普通队列而不是被吞掉', async () => {
    const toolGate = deferred<string>()
    const toolStarted = deferred()
    const h = createHarness(
      async function* (req) {
        if (req.step === 1) yield* toolCallChunks('call-stop', 'sleep 30')
        else yield* textChunks('不该自动继续')
      },
      async () => {
        toolStarted.resolve()
        return { content: await toolGate.promise }
      },
    )

    await h.sessions.prompt(h.sid, { mode: 'queue', content: [{ type: 'text', text: '长任务' }] })
    await toolStarted.promise
    await h.sessions.prompt(h.sid, { mode: 'steer', content: [{ type: 'text', text: '还没注入就停止' }] })
    expect(h.queueFrame().some((i) => i.placement === 'steering')).toBe(true)

    h.sessions.cancel(h.sid)
    toolGate.resolve('ABORTED_TOOL_LATE_RESULT')
    // cancel() 会同步先发 turn/end 并置 record.running=false，转回队列发生在后台回合的
    // finally 里；必须等转队真正落盘可见后再断言。
    await waitFor(
      () =>
        h.sessions.queueView(h.sid).items.some((item) => item.content.includes('还没注入就停止')) &&
        !h.queueFrame().some((i) => i.placement === 'steering') &&
        !h.record().running,
    )

    expect(h.llmCalls).toHaveLength(1)
    const view = h.sessions.queueView(h.sid)
    expect(view.paused).toBe(true)
    expect(view.items.some((item) => item.content.includes('还没注入就停止'))).toBe(true)
    // 不在 steering 缓冲残留，QueueDock 中可见可恢复。
    expect(h.queueFrame().some((i) => i.placement === 'steering')).toBe(false)
    expect(h.queueFrame().some((i) => i.placement === 'queued')).toBe(true)
  })
})
