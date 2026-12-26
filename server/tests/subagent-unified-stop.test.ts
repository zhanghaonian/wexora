import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { runWithToolSignal } from '../src/services/toolPermissions.js'
import type { LlmChunk, LlmMessage, SessionEnhancements, SessionService } from '../src/services/sessions.js'
import type { SubagentService } from '../src/services/subagents.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-sub-stop-'))
process.env.WEXORA_SERVER_DATA = tmpRoot

const { SessionService: SessionServiceCtor } = await import('../src/services/sessions.js')
const { SubagentService: SubagentServiceCtor } = await import('../src/services/subagents.js')
const { registerSubagentMethods } = await import('../src/methods/subagents.js')
const { dispatch } = await import('../src/rpc/router.js')

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

interface Harness {
  caseDir: string
  sessions: SessionService
  subagents: SubagentService
  parentId: string
  llmCalls: number
  liveCalls: number
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
})

/**
 * 构造真实 SessionService + SubagentService：子会话模型流先吐一句进度正文，然后挂起直到 abort。
 * 若 prompt 内容包含「快任务」，则立即完成。
 */
function createHarness(opts: { maxConcurrencyBlock?: boolean } = {}): Harness {
  const caseDir = fs.mkdtempSync(path.join(tmpRoot, 'case-'))
  process.env.WEXORA_SERVER_DATA = caseDir
  const state = { llmCalls: 0, liveCalls: 0 }
  const executor = {
    async *chatStream(req: { messages: LlmMessage[]; signal?: AbortSignal }): AsyncGenerator<LlmChunk> {
      state.llmCalls += 1
      const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')
      const raw = lastUser?.content
      const promptText = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '')
      if (promptText.includes('快任务')) {
        const text = '快任务结论'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      state.liveCalls += 1
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '正在分析子任务的中间进度…' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '正在分析子任务的中间进度…' } }
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) {
          resolve()
          return
        }
        req.signal?.addEventListener('abort', () => resolve(), { once: true })
        setTimeout(resolve, 20_000).unref?.()
      })
      yield { type: 'finish', reason: { kind: 'aborted' } }
    },
  }
  const enhancements: SessionEnhancements = {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    toolList: () => [],
    tools: { run: async () => ({ content: 'OK' }) },
  }
  const sessions = new SessionServiceCtor(executor as never, enhancements, () => ({
    provider: 'anthropic',
    model: 'claude-sonnet-4',
  }))
  const subagents = new SubagentServiceCtor(sessions)
  const parentId = sessions.create({ sessionId: `s-parent-${Math.random().toString(36).slice(2, 8)}`, title: '父会话' }).sessionId
  cleanups.push(() => {
    try {
      subagents.cancelDescendants(parentId)
      const running = (sessions as unknown as { running?: Map<string, AbortController> }).running
      running?.forEach((controller) => controller.abort())
      subagents.dispose()
    } catch {
      /* ignore */
    }
  })
  return { caseDir, sessions, subagents, parentId, ...state, get llmCalls() { return state.llmCalls }, get liveCalls() { return state.liveCalls } }
}

async function waitFor(cond: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 15))
  }
}

describe('子智能体委派关联与统一停止', () => {
  it('ALS 传递工具 callId + 父 AbortSignal：details 精确归属并带角色/模型/实时正文，signal abort 直接中止不重试', async () => {
    const h = createHarness()
    const parentSignal = new AbortController()
    const waiter = runWithToolSignal(parentSignal.signal, () =>
      h.subagents.runAndWait(h.parentId, '扫描鉴权绕过风险', {
        role: '安全审查员',
        selection: { provider: 'anthropic', model: 'claude-sonnet-4' },
        retry: 2,
      }),
    'call-task-sec-1')

    await waitFor(() => h.subagents.details(h.parentId).items.length === 1 && h.subagents.details(h.parentId).items[0]!.text.length > 0)
    const before = h.subagents.details(h.parentId).items[0]!
    expect(before.parentToolCallId).toBe('call-task-sec-1')
    expect(before.role).toBe('安全审查员')
    expect(before.model).toBe('claude-sonnet-4')
    expect(before.provider).toBe('anthropic')
    expect(before.label).toContain('扫描鉴权绕过风险')
    expect(before.status).toBe('running')
    expect(before.activity).toBe('running')

    parentSignal.abort()
    const result = await waiter
    expect(result.status).toBe('aborted')
    expect(result.text).toBe('子智能体已取消')
    await waitFor(() => h.subagents.details(h.parentId).items[0]?.status === 'aborted')
    expect(h.llmCalls).toBe(1) // 不触发 retry
  })

  it('Semaphore 排队取消：并发上限占满后，排队中的子任务收到 signal abort 立即返回 aborted，不等在位任务结束', async () => {
    const h = createHarness()
    const ctl = new AbortController()
    const runners = Array.from({ length: 6 }, (_, index) =>
      runWithToolSignal(ctl.signal, () =>
        h.subagents.runAndWait(h.parentId, `排队任务 ${index + 1}`, { role: `工人${index + 1}` }),
      'call-parallel-batch'),
    )
    await waitFor(() => h.liveCalls === 4)
    const t0 = Date.now()
    ctl.abort()
    const results = await Promise.all(runners)
    expect(Date.now() - t0).toBeLessThan(2_000)
    for (const r of results) expect(r.status).toBe('aborted')
    await waitFor(() => h.subagents.details(h.parentId).items.every((item) => item.status === 'aborted'))
  })

  it('cancelDescendants（父回合 onCancel / 后台子会话兜底）：连未显式传 signal 的孙级后代一并取消并落盘', async () => {
    const h = createHarness()
    // 后台 prompt 派出的 continuable 子会话（不经 runAndWait，不占 signal）
    h.subagents.prompt(
      h.parentId,
      's-bg-child-1',
      'continuable',
      [{ type: 'text', text: '后台持续调研任务' }],
      undefined,
      undefined,
      { role: '调研员', parentToolCallId: 'call-bg-1' },
    )
    await waitFor(() => h.liveCalls === 1)

    const res = h.subagents.cancelDescendants(h.parentId)
    expect(res.cancelled).toBe(1)
    await waitFor(() => h.subagents.details(h.parentId).items[0]?.status === 'aborted')
    expect(h.sessions.list().items.find((i) => i.sessionId === 's-bg-child-1')?.running).toBe(false)

    // 持久化到 data/subagents.json 的关系记录带角色与 callId
    const persisted = JSON.parse(fs.readFileSync(path.join(h.caseDir, 'subagents.json'), 'utf8')) as {
      entries: Array<{ childSessionId: string; role?: string; parentToolCallId?: string; status: string }>
    }
    const saved = persisted.entries.find((e) => e.childSessionId === 's-bg-child-1')
    expect(saved?.role).toBe('调研员')
    expect(saved?.parentToolCallId).toBe('call-bg-1')
    expect(saved?.status).toBe('aborted')
  })

  it('RPC 契约：subagent.details 返回实时详情；subagent.interruptMany 幂等批量停止；正常完成不受影响', async () => {
    const h = createHarness()
    registerSubagentMethods({ sessions: h.sessions, service: h.subagents })

    const fast = await h.subagents.runAndWait(h.parentId, '快任务验证正常返回', { role: '快手' })
    expect(fast.status).toBe('done')
    expect(fast.text).toContain('快任务结论')

    h.subagents.prompt(h.parentId, 's-live-a', 'continuable', [{ type: 'text', text: '慢任务 A' }], undefined, undefined, {
      role: '审查员',
    })
    h.subagents.prompt(h.parentId, 's-live-b', 'continuable', [{ type: 'text', text: '慢任务 B' }], undefined, undefined, {
      role: '实现者',
    })
    await waitFor(() => h.liveCalls === 2)

    const detailRes = await dispatch('subagent.details', { parentSessionId: h.parentId })
    expect(detailRes.ok).toBe(true)
    const items = (detailRes as { value: { items: Array<{ childSessionId: string; role: string }> } }).value.items
    expect(items.length).toBe(3)
    expect(items.map((i) => i.role).sort()).toEqual(['实现者', '审查员', '快手'].sort())

    const stopRes = await dispatch('subagent.interruptMany', {
      parentSessionId: h.parentId,
      childSessionIds: ['s-live-a', 's-live-b', 's-already-gone'],
    })
    expect(stopRes).toEqual({ ok: true, value: { accepted: true, count: 2 } })
    await waitFor(() => h.liveCalls === 2 && h.subagents.details(h.parentId).items.filter((i) => i.status === 'aborted').length === 2)
  })
})
