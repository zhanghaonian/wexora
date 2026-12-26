/**
 * subagent 域：父子会话关系与子会话生命周期。
 *
 * 框架的 subagent 不是独立服务，而是「挂在父会话下的普通会话」：子会话与父会话
 * 共用同一个 SessionService（同一 executor / 技能注入 / Agent 预设 / 工具面），
 * 因此这里不新起会话存储，只维护父子关系目录（`data/subagents.json`）与子会话
 * 生命周期，实际回合仍由 `SessionService.prompt` 驱动。
 *
 * 广播（框架语义）：
 *   - 建子会话：host 面 `host/session-added`，带 `origin:'subagent'` 与
 *     `parentSessionId`（侧栏把子会话挂到父会话下）。
 *   - 子会话回合结束：mux 面一条属于**父会话**的 `subagent/result` 事件，
 *     data 带 childSessionId / 最终文本 / 状态。
 *
 * 复用 SessionService 的代价：`SessionService.create` 会先广播一条不带 origin 的
 * `host/session-added`，这里再补一条带 origin 的；前端按 sessionId 折叠，重复帧无害。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import type { SessionService } from './sessions.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { currentToolCallId, currentToolSignal, getAgentDepth, getSessionAccessMode, sessionSandboxOverride, setAgentDepth, setPlanMode, setSessionAccessMode, setSessionSandbox } from './toolPermissions.js'
import type { SandboxLevel } from './subagentCaps.js'
import { createWorktree } from './worktree.js'
import type { TaskCenter } from './taskCenter.js'
import { estimateTokens } from './contextBudget.js'
import { runWithToolTrace } from './toolPermissions.js'

export type SubagentMode = 'one-shot' | 'continuable'
export type SubagentActivity = 'running' | 'inactive'
export type SubagentStatus = 'inactive' | 'running' | 'done' | 'error' | 'aborted'

/** 父子关系目录里的一行（持久化形状，非 wire 形状）。 */
export interface SubagentEntry {
  parentSessionId: string
  childSessionId: string
  mode: SubagentMode
  label: string
  status: SubagentStatus
  hasChildren: boolean
  createdAt: number
  updatedAt: number
  finalText?: string
  turn?: number
  /** C-11：本次委派运行 id（start / progress / result / end 共享）。 */
  runId?: string
  /** C-11：已发出 subagent/end 的 runId（保证每次 run 恰好一条 end）。 */
  lastEndRunId?: string
  /**
   * C-8：该子智能体相对顶层会话的嵌套深度（0 = 顶层会话的直接子级）。
   * 持久化在目录里，前端 / 诊断能直接看出嵌套层级，不必再问
   * `toolPermissions`（重启后内存值会丢）。
   */
  depth?: number
  /** 角色名（审查员 / 实现者 / 自定义），委派卡优先展示。 */
  role?: string
  /** 本次委派使用的模型选择（详情 RPC 展示用）。 */
  model?: { provider: string; model: string }
  /** 发起本次委派的父会话工具调用 id（`tool.call` 的 callId），供委派卡精确归属。 */
  parentToolCallId?: string
}

/** subagent.list 的健康子会话行（wire 形状，见 client bundle subagentListEntrySchema）。 */
export interface SubagentChildEntry {
  kind: 'child'
  id: string
  mode: SubagentMode
  activity: SubagentActivity
  hasChildren: boolean
  label?: string
}

/** subagent.list 的诊断行：目录里有记录但会话存储已读不到。 */
export interface SubagentDiagnosticEntry {
  kind: 'diagnostic'
  id: string
  reason: 'corrupt' | 'unsupported' | 'unavailable'
}

export type SubagentListEntry = SubagentChildEntry | SubagentDiagnosticEntry

export interface SubagentHistoryOptions {
  /** 只返回 seq <= beforeSeq 的事件（分页游标）。 */
  beforeSeq?: number
  /** 最多返回条数。 */
  maxMessages?: number
}

let messageIdCounter = 0

function newMessageId(): string {
  messageIdCounter += 1
  return `m-${Date.now().toString(36)}-${messageIdCounter.toString(36)}`
}

function newSubagentRunId(): string {
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function truncateLabel(text: string): string {
  const flattened = text.replace(/\s+/g, ' ').trim()
  return flattened.length <= 40 ? flattened : `${flattened.slice(0, 40)}…`
}

export class SubagentService {
  private readonly file = path.join(ensureDataDir(), 'subagents.json')
  private entries: SubagentEntry[] = []
  /** childSessionId -> entry，事件流按子会话 id 过滤。 */
  private readonly byChild = new Map<string, SubagentEntry>()
  private unsubscribe: (() => void) | undefined
  /** `runAndWait` 的等待者：childSessionId → resolve/reject/timer。 */
  private readonly waiters = new Map<
    string,
    {
      resolve: (value: { childSessionId: string; text: string; status: SubagentStatus }) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  /** 并发上限：同时运行的子智能体数量（C-10：动态全局 + 按父会话分组双层上限）。 */
  private readonly semaphore: DynamicSemaphore
  private configuredMaxConcurrent: number
  private globalMaxProvider: (() => number | undefined) | undefined
  private parentMaxResolver: ((parentSessionId: string) => number | undefined) | undefined

  /** C-10：热更新默认全局并发上限（未配置 provider 时立即生效）。 */
  setMaxConcurrent(n: number): void {
    if (!Number.isFinite(n) || n < 1) throw new Error('maxConcurrent must be a positive number')
    this.configuredMaxConcurrent = Math.min(64, Math.floor(n))
    this.semaphore.setDefaultMax(this.configuredMaxConcurrent)
  }

  /** C-10：绑定 settings `agent-subagents.maxConcurrent` 热读来源。 */
  setMaxConcurrentProvider(fn: (() => number | undefined) | undefined): void {
    this.globalMaxProvider = fn
    this.semaphore.pump()
  }

  /** C-10：按父会话提供预设 `subagents.maxConcurrent`（与全局取小）。 */
  setParentMaxConcurrentResolver(fn: ((parentSessionId: string) => number | undefined) | undefined): void {
    this.parentMaxResolver = fn
    this.semaphore.pump()
  }
  /** P2-7：任务中心（可选；由 index.ts 注入）。 */
  private taskCenter: TaskCenter | undefined

  setTaskCenter(center: TaskCenter): void {
    this.taskCenter = center
  }

  /** P2-7：把子智能体状态同步到任务中心。 */
  private syncTask(entry: SubagentEntry): void {
    this.taskCenter?.upsert({
      id: `subagent:${entry.childSessionId}`,
      kind: 'subagent',
      refId: entry.childSessionId,
      sessionId: entry.parentSessionId,
      title: entry.label,
      status:
        entry.status === 'running'
          ? 'running'
          : entry.status === 'done'
            ? 'completed'
            : entry.status === 'error'
              ? 'failed'
              : entry.status === 'aborted'
                ? 'cancelled'
                : 'completed',
    })
  }

  constructor(
    private readonly sessions: SessionService,
    options?: { maxConcurrent?: number },
  ) {
    const envRaw = Number(process.env.WEXORA_SUBAGENT_MAX_CONCURRENT)
    const envDefault = Number.isFinite(envRaw) && envRaw >= 1 ? Math.min(64, Math.floor(envRaw)) : 4
    this.configuredMaxConcurrent = options?.maxConcurrent !== undefined && Number.isFinite(options.maxConcurrent) && options.maxConcurrent >= 1
      ? Math.min(64, Math.floor(options.maxConcurrent))
      : envDefault
    this.semaphore = new DynamicSemaphore(this.configuredMaxConcurrent, {
      globalMax: () => this.globalMaxProvider?.(),
      keyMax: (parentSessionId) => this.parentMaxResolver?.(parentSessionId),
    })
    this.load()
    // 进程内单例订阅：子会话回合事件经此驱动父子关系状态与 subagent/result。
    this.unsubscribe = eventBus.subscribe('mux', (frame) => this.onMuxFrame(frame))
  }

  /** 退订事件流（进程退出或测试装配用）。 */
  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { entries?: SubagentEntry[] }
      this.entries = Array.isArray(parsed.entries) ? parsed.entries : []
    } catch {
      this.entries = []
    }
    this.reindex()
  }

  private reindex(): void {
    this.byChild.clear()
    for (const entry of this.entries) this.byChild.set(entry.childSessionId, entry)
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ entries: this.entries }), 'subagents')
  }

  // ------------------------------------------------------------------ 事件流

  private onMuxFrame(frame: { method?: string; payload?: unknown }): void {
    if (frame.method !== 'session/event') return
    const payload = frame.payload as
      | { type?: string; sessionId?: string; event?: { type?: string; data?: unknown } }
      | undefined
    if (payload?.type !== 'session/event' || typeof payload.sessionId !== 'string') return
    const entry = this.byChild.get(payload.sessionId)
    if (entry === undefined) return
    const type = payload.event?.type
    if (type === 'turn/start') {
      entry.status = 'running'
      entry.updatedAt = Date.now()
      this.persist()
      this.syncTask(entry)
      return
    }
    // C-11：子回合进行中聚合 tool/call 发进度（限前 30 次避免长任务刷屏）。
    if (type === 'tool/call') {
      const count = this.liveProgressCounts.get(entry.childSessionId) ?? 0
      if (count < 30) {
        this.liveProgressCounts.set(entry.childSessionId, count + 1)
        const d = (payload.event?.data ?? {}) as { name?: string }
        const liveProgress = this.sessions.appendExternal(entry.parentSessionId, 'subagent/progress', {
          childSessionId: entry.childSessionId,
          ...(entry.runId === undefined ? {} : { runId: entry.runId }),
          phase: 'tool',
          toolName: typeof d.name === 'string' ? d.name : '',
          status: 'running',
        })
        eventBus.publishMux('session/event', { type: 'session/event', sessionId: entry.parentSessionId, event: liveProgress })
      }
      return
    }
    if (type !== 'turn/end') return
    const data = payload.event?.data as { turn?: number; reason?: { kind?: string } } | undefined
    entry.status =
      data?.reason?.kind === 'error'
        ? 'error'
        : data?.reason?.kind === 'aborted'
          ? 'aborted'
          : 'done'
    if (typeof data?.turn === 'number') entry.turn = data.turn
    entry.finalText = this.finalTextOf(entry.childSessionId)
    entry.updatedAt = Date.now()
    this.persist()
    this.syncTask(entry)
    const waiter = this.waiters.get(entry.childSessionId)
    if (waiter !== undefined) {
      clearTimeout(waiter.timer)
      this.waiters.delete(entry.childSessionId)
      waiter.resolve({ childSessionId: entry.childSessionId, text: entry.finalText ?? '', status: entry.status })
    }
    // 进度帧（P4-06）：每个子回合结束都向父会话推一条 subagent/progress，
    // 父会话 / UI 可以看到中间结果，而不是只等最终 result。
    const progress = this.sessions.appendExternal(entry.parentSessionId, 'subagent/progress', {
      childSessionId: entry.childSessionId,
      ...(entry.runId === undefined ? {} : { runId: entry.runId }),
      phase: 'turn-end',
      status: entry.status,
      text: (entry.finalText ?? '').slice(0, 2_000),
    })
    eventBus.publishMux('session/event', {
      type: 'session/event',
      sessionId: entry.parentSessionId,
      event: progress,
    })
    this.emitParentResult(entry)
    this.emitSubagentEnd(entry, data?.reason?.kind ?? 'stop')
  }

  private readonly liveProgressCounts = new Map<string, number>()

  private emitSubagentEnd(entry: SubagentEntry, stopReason: string): void {
    const runId = entry.runId ?? 'run-unknown'
    if (entry.lastEndRunId === runId) return
    entry.lastEndRunId = runId
    this.persist()
    const tokens = this.sessions.tokenUsageOf(entry.childSessionId)
    const cost = this.sessions.costUsageOf(entry.childSessionId)
    const endEvent = this.sessions.appendExternal(entry.parentSessionId, 'subagent/end', {
      runId,
      childSessionId: entry.childSessionId,
      status: entry.status,
      stopReason,
      text: entry.finalText ?? '',
      usage: { tokens, cost },
      durationMs: Math.max(0, entry.updatedAt - entry.createdAt),
    })
    eventBus.publishMux('session/event', { type: 'session/event', sessionId: entry.parentSessionId, event: endEvent })
  }

  /** 子会话最近一条 assistant/message 的正文（给父会话的 result 事件用）。 */
  private finalTextOf(childSessionId: string): string {
    try {
      const { events } = this.sessions.history(childSessionId)
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index].event
        if (event.type !== 'assistant/message') continue
        const message = (event.data as { message?: { content?: unknown } } | undefined)?.message
        const blocks = Array.isArray(message?.content) ? message?.content : []
        const text = blocks
          .filter((block) => block !== null && typeof block === 'object' && (block as { type?: string }).type === 'text')
          .map((block) => ((block as { text?: unknown }).text))
          .filter((text): text is string => typeof text === 'string')
          .join('')
        if (text.length > 0) return text
      }
    } catch {
      /* 子会话记录可能已消失；结果事件仍要发，文本留空 */
    }
    return ''
  }

  /** 向父会话广播一条 subagent/result（mux 面，sessionId = 父会话）。 */
  private emitParentResult(entry: SubagentEntry): void {
    // 先落进父会话的事件流（走父会话自己的 seq），再推同一帧 —— 这样父会话的
    // session.history 与实时帧一一对应，不会出现两套 seq。
    const event = this.sessions.appendExternal(entry.parentSessionId, 'subagent/result', {
      childSessionId: entry.childSessionId,
      parentSessionId: entry.parentSessionId,
      ...(entry.runId === undefined ? {} : { runId: entry.runId }),
      mode: entry.mode,
      status: entry.status,
      text: entry.finalText ?? '',
      ...(entry.turn === undefined ? {} : { turn: entry.turn }),
    })
    eventBus.publishMux('session/event', {
      type: 'session/event',
      sessionId: entry.parentSessionId,
      event,
    })
  }

  // ------------------------------------------------------------------ 校验

  /** 父会话必须存在，否则按框架语义抛 subagent-parent-unavailable。 */
  private requireParent(parentSessionId: string): void {
    if (parentSessionId.length === 0 || !this.sessionExists(parentSessionId)) {
      throw new RpcFailure('subagent-parent-unavailable', `parent session "${parentSessionId}" is unavailable`, { parentSessionId })
    }
  }

  private sessionExists(sessionId: string): boolean {
    return this.sessions.list().items.some((item) => item.sessionId === sessionId)
  }

  private requireChild(parentSessionId: string, childSessionId: string): SubagentEntry {
    if (childSessionId.length === 0) {
      throw new RpcFailure('subagent-not-found', 'childSessionId is required', { parentSessionId, childSessionId })
    }
    const entry = this.byChild.get(childSessionId)
    if (entry === undefined || entry.parentSessionId !== parentSessionId || !this.sessionExists(childSessionId)) {
      throw new RpcFailure('subagent-not-found', `subagent "${childSessionId}" not found under "${parentSessionId}"`, { parentSessionId, childSessionId })
    }
    return entry
  }

  /** P4-5：子会话必须是 parent 的直接子或后代（防跨父操作）。 */
  private requireDescendant(parentSessionId: string, childSessionId: string): SubagentEntry {
    if (childSessionId.length === 0) {
      throw new RpcFailure('subagent-not-found', 'childSessionId is required', { parentSessionId, childSessionId })
    }
    let current: string | undefined = childSessionId
    const seen = new Set<string>()
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      const entry = this.byChild.get(current)
      if (entry === undefined) break
      if (entry.parentSessionId === parentSessionId && this.sessionExists(current)) return entry
      current = entry.parentSessionId
    }
    throw new RpcFailure(
      'subagent-parent-mismatch',
      `subagent "${childSessionId}" is not a descendant of "${parentSessionId}"`,
      { parentSessionId, childSessionId },
    )
  }

  // ------------------------------------------------------------------ 读面

  list(parentSessionId: string): { entries: SubagentListEntry[]; parentAvailable: boolean } {
    this.requireParent(parentSessionId)
    const running = new Map(this.sessions.list().items.map((item) => [item.sessionId, item.running]))
    const entries = this.entries
      .filter((entry) => entry.parentSessionId === parentSessionId)
      .map((entry): SubagentListEntry => {
        if (!this.sessionExists(entry.childSessionId)) {
          return { kind: 'diagnostic', id: entry.childSessionId, reason: 'unavailable' }
        }
        const activity: SubagentActivity = running.get(entry.childSessionId) === true ? 'running' : 'inactive'
        const hasChildren = this.entries.some((other) => other.parentSessionId === entry.childSessionId)
        return {
          kind: 'child',
          id: entry.childSessionId,
          mode: entry.mode,
          activity,
          hasChildren,
          label: entry.label,
        }
      })
    return { entries, parentAvailable: true }
  }

  history(
    parentSessionId: string,
    childSessionId: string,
    _mode: SubagentMode,
    options?: SubagentHistoryOptions,
  ): { events: Array<{ event: unknown }>; hasMore: boolean } {
    this.requireParent(parentSessionId)
    this.requireChild(parentSessionId, childSessionId)
    const { events, hasMore } = this.sessions.history(childSessionId)
    let filtered = events
    if (options?.beforeSeq !== undefined) {
      filtered = filtered.filter((entry) => entry.event.seq <= (options.beforeSeq as number))
    }
    if (options?.maxMessages !== undefined) {
      const max = options.maxMessages as number
      filtered = max >= filtered.length ? filtered : filtered.slice(filtered.length - max)
    }
    return { events: filtered, hasMore }
  }

  // ------------------------------------------------------------------ 写面

  /**
   * 向子会话发一轮 prompt。子会话不存在时按框架语义隐式建立（continuable），
   * 并建立父子关系、广播 host/session-added（origin:'subagent'）。
   * 立即返回 messageId；回合在后台跑，进度经 mux 流下行。
   */
  prompt(
    parentSessionId: string,
    childSessionId: string,
    mode: SubagentMode,
    content: unknown,
    clientTimeZone?: string,
    selection?: { provider: string; model: string; reasoningEffort?: string },
    meta?: { parentToolCallId?: string; role?: string; model?: { provider: string; model: string }; runId?: string },
  ): { messageId: string } {
    this.requireParent(parentSessionId)
    if (mode !== 'continuable') {
      throw new RpcFailure('bad-request', 'subagent.prompt requires mode "continuable"', { issues: ['mode must be "continuable"'] })
    }
    if (childSessionId.length === 0) {
      throw new RpcFailure('bad-request', 'childSessionId is required', { issues: ['childSessionId is required'] })
    }
    const text = extractText(content)
    if (text.trim().length === 0) {
      throw new RpcFailure('bad-request', 'content is required', { issues: ['content is required'] })
    }

    const effectiveMeta = meta === undefined ? { runId: newSubagentRunId() } : { ...meta, runId: meta.runId ?? newSubagentRunId() }
    let entry = this.byChild.get(childSessionId)
    if (entry === undefined || entry.parentSessionId !== parentSessionId) {
      entry = this.createChild(parentSessionId, childSessionId, text, effectiveMeta)
    } else {
      entry.runId = effectiveMeta.runId
      if (meta?.role !== undefined) entry.role = meta.role
      if (meta?.model !== undefined) entry.model = meta.model
      if (meta?.parentToolCallId !== undefined) entry.parentToolCallId = meta.parentToolCallId
    }

    const messageId = newMessageId()
    // 复用父会话同一个 SessionService：executor / 增强面完全一致。
    void runWithToolTrace(entry.runId === undefined ? {} : { runId: entry.runId }, () => this.sessions
      .prompt(childSessionId, {
        mode: 'queue',
        content: [{ type: 'text', text }],
        ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
        ...(selection === undefined
          ? {}
          : {
              provider: selection.provider,
              model: selection.model,
              ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
            }),
      })
      .catch((error: unknown) => {
        console.error(`[wexora-server] subagent "${childSessionId}" 回合失败：`, error)
      }))
    entry.status = 'running'
    entry.updatedAt = Date.now()
    this.persist()
    this.syncTask(entry)
    return { messageId }
  }

  /**
   * 派发一个子任务并等待它结束（模型可调用的 `task` 工具用）。
   *
   * 与 `prompt` 的区别：返回 Promise，子会话 `turn/end` 时 resolve，
   * 带超时；超时后取消子会话，避免孤儿回合。
   */
  async runAndWait(
    parentSessionId: string,
    prompt: string,
    options: {
      selection?: { provider: string; model: string; reasoningEffort?: string }
      timeoutMs?: number
      depth?: number
      /** 子智能体工具面裁剪；undefined = 不限制。 */
      toolAllowlist?: string[]
      /** P1-8：允许写入的目录。 */
      writeScope?: string[]
      /** C-9：会话级沙箱级别（none = 不走 helper，full = 强制 helper）。 */
      sandbox?: SandboxLevel
      /** G-8：子会话初始 planMode（fork 时继承父会话）。 */
      planMode?: boolean
      /** G-8：context 截断字符上限；X-8 起默认按 contextTokens（3_000）预算裁剪。 */
      contextChars?: number
      /** X-8：父 transcript token 预算（默认 3_000，保留最近一条用户纠正整段）。 */
      contextTokens?: number
      /** G-8：调用方预分配的 childSessionId（后台派单可立即返回 id）。 */
      childSessionId?: string
      /** 额外上下文（父任务摘要 / 约束），拼在任务前。 */
      context?: string
      /** 角色名，用于子会话标题 / 标签。 */
      role?: string
      /** 失败重试次数（不含首次）。 */
      retry?: number
      /** 输出 token 配额；超过按失败返回。 */
      maxTokens?: number
      /** P5-2：成本配额（USD）；超过按失败返回。 */
      maxCostUsd?: number
      /** P5-2：是否继承父会话的回合预算（默认 true）。 */
      inheritBudget?: boolean
      /** 文件系统隔离：shared（默认）/ worktree。 */
      isolation?: 'shared' | 'worktree'
      /** P1-22：调用方取消（工作流节点超时 / 停止）时中止子会话。 */
      signal?: AbortSignal
    } = {},
  ): Promise<{
    childSessionId: string
    text: string
    status: SubagentStatus
    worktree?: string
    tokens?: number
    cost?: number
    budget?: { tokens: number; cost: number; maxTokens?: number; maxCostUsd?: number; exceeded: boolean }
  }> {
    const attempts = Math.max(1, (options.retry ?? 0) + 1)
    // P1：父工具调用未显式传 signal 时，自动继承 ALS 中的父回合 AbortSignal，
    // 保证用户点「停止」时正在跑的子智能体（含重试循环）一并取消。
    const signal = options.signal ?? currentToolSignal()
    const isAborted = (): boolean => signal?.aborted === true
    const effectiveOptions = signal === undefined ? options : { ...options, signal }
    if (isAborted()) {
      return { childSessionId: '', text: '子智能体已取消', status: 'aborted' }
    }
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (isAborted()) {
        return { childSessionId: '', text: '子智能体已取消', status: 'aborted' }
      }
      try {
        await this.semaphore.acquire(parentSessionId, signal)
      } catch (error) {
        if (isAborted()) return { childSessionId: '', text: '子智能体已取消', status: 'aborted' }
        throw error
      }
      try {
        if (isAborted()) {
          return { childSessionId: '', text: '子智能体已取消', status: 'aborted' }
        }
        return await this.runOnce(parentSessionId, prompt, effectiveOptions)
      } catch (error) {
        if (isAborted()) {
          return { childSessionId: '', text: '子智能体已取消', status: 'aborted' }
        }
        lastError = error
        // P4-C：重试前删掉这次失败的子会话，避免 `retry: 3` 留下 3 个死会话。
        const failedChild = (error as { childSessionId?: string }).childSessionId
        if (failedChild !== undefined) {
          try {
            this.sessions.remove(failedChild)
          } catch {
            /* 会话已被清理 */
          }
          this.removeEntry(failedChild)
        }
        if (attempt >= attempts - 1) throw error
      } finally {
        this.semaphore.release(parentSessionId)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  private async runOnce(
    parentSessionId: string,
    prompt: string,
    options: {
      selection?: { provider: string; model: string; reasoningEffort?: string }
      timeoutMs?: number
      depth?: number
      toolAllowlist?: string[]
      /** P1-8：允许写入的目录。 */
      writeScope?: string[]
      /** C-9：会话级沙箱级别（none = 不走 helper，full = 强制 helper）。 */
      sandbox?: SandboxLevel
      /** G-8：子会话初始 planMode（fork 时继承父会话）。 */
      planMode?: boolean
      /** G-8：context 截断字符上限；X-8 起默认按 contextTokens（3_000）预算裁剪。 */
      contextChars?: number
      /** X-8：父 transcript token 预算（默认 3_000，保留最近一条用户纠正整段）。 */
      contextTokens?: number
      /** G-8：调用方预分配的 childSessionId（后台派单可立即返回 id）。 */
      childSessionId?: string
      context?: string
      role?: string
      maxTokens?: number
      /** P5-2：成本配额（USD）；超过按失败返回。 */
      maxCostUsd?: number
      /** P5-2：是否继承父会话的回合预算（默认 true）。 */
      inheritBudget?: boolean
      isolation?: 'shared' | 'worktree'
      signal?: AbortSignal
    },
  ): Promise<{
    childSessionId: string
    text: string
    status: SubagentStatus
    worktree?: string
    tokens?: number
    cost?: number
    budget?: { tokens: number; cost: number; maxTokens?: number; maxCostUsd?: number; exceeded: boolean }
  }> {
    const childSessionId = options.childSessionId ?? `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    // P1-18：默认超时从 120s 提到 600s。之前 `npm install && npm test`
    // 必然在 2 分钟被砍；真实实现任务经常需要更久。
    const timeoutMs = options.timeoutMs ?? 600_000
    if (options.depth !== undefined) setAgentDepth(childSessionId, options.depth)
    // P0-5：子会话继承父会话的访问模式。之前子会话回落到默认 workspace-write，
    // 只读父会话可以派出会写文件的子代理。
    setSessionAccessMode(childSessionId, getSessionAccessMode(parentSessionId))
    const childSandbox = options.sandbox ?? sessionSandboxOverride(parentSessionId)
    if (childSandbox !== undefined) setSessionSandbox(childSessionId, childSandbox)
    if (options.planMode !== undefined) setPlanMode(childSessionId, options.planMode)

    // worktree 隔离：子会话的 cwd 指向独立工作树。
    let worktree: string | undefined
    if (options.isolation === 'worktree') {
      const parent = this.sessions.list().items.find((item) => item.sessionId === parentSessionId)
      if (parent?.cwd) worktree = createWorktree(parent.cwd, childSessionId)
    }

    const header: string[] = []
    if (options.role !== undefined && options.role.trim().length > 0) {
      header.push(`# 角色\n你是「${options.role.trim()}」。`)
    }
    if (options.context !== undefined && options.context.trim().length > 0) {
      // P1-20：保留 transcript 的尾部（最新讨论）。之前从头部截，第 3 轮起
      // 角色看不到最新的讨论内容。
      const trimmedContext = trimParentTranscript(
        options.context.trim(),
        options.contextTokens ?? 3_000,
        options.contextChars,
      )
      header.push(`# 上下文\n${trimmedContext}`)
    }
    header.push(`# 任务\n${prompt.trim()}`)
    const fullPrompt = header.join('\n\n')

    const waited = new Promise<{ childSessionId: string; text: string; status: SubagentStatus }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiters.delete(childSessionId)
          void this.sessions.cancel(childSessionId)
          reject(new Error(`子智能体超时（${Math.round(timeoutMs / 1000)}s）`))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
        this.waiters.set(childSessionId, { resolve, reject, timer })
        // P1-22：调用方取消（工作流节点超时 / 停止）时中止子会话，
        // 避免它在工作流继续后继续写文件。
        if (options.signal !== undefined) {
          if (options.signal.aborted) {
            clearTimeout(timer)
            this.waiters.delete(childSessionId)
            reject(new Error('子智能体已取消'))
            return
          }
          options.signal.addEventListener(
            'abort',
            () => {
              const waiter = this.waiters.get(childSessionId)
              if (waiter === undefined) return
              clearTimeout(waiter.timer)
              this.waiters.delete(childSessionId)
              void this.sessions.cancel(childSessionId)
              waiter.reject(new Error('子智能体已取消'))
            },
            { once: true },
          )
        }
      },
    )
    try {
      const callId = currentToolCallId()
      this.prompt(
        parentSessionId,
        childSessionId,
        'continuable',
        [{ type: 'text', text: fullPrompt }],
        undefined,
        options.selection,
        {
          runId: newSubagentRunId(),
          ...(options.role !== undefined && options.role.trim().length > 0 ? { role: options.role.trim() } : {}),
          ...(options.selection !== undefined
            ? { model: { provider: options.selection.provider, model: options.selection.model } }
            : {}),
          ...(callId !== undefined ? { parentToolCallId: callId } : {}),
        },
      )
      // 子会话已由 prompt 同步创建，这里再设置工具面 / cwd。
      // C-8：runOnce 显式传入的深度覆盖 createChild 推算的值（并落盘）。
      if (options.depth !== undefined) {
        setAgentDepth(childSessionId, options.depth)
        this.sessions.rememberDepth(childSessionId, options.depth)
      }
      // P1-8：能力交集结果一次性写进子会话（工具面 / 写范围）。
      this.sessions.setSubagentCaps(childSessionId, {
        ...(options.toolAllowlist === undefined ? {} : { tools: options.toolAllowlist }),
        ...(options.writeScope === undefined ? {} : { writeScope: options.writeScope }),
        ...(options.role !== undefined ? { role: options.role } : {}),
        mode: 'continuable',
      })
      // P5-2：预算护栏。显式配额优先；否则继承父会话的回合预算，
      // 避免子智能体在父会话限流后继续无限消耗。
      const parentBudget = this.sessions.budget(parentSessionId)
      const budgetTokens =
        options.maxTokens ?? (options.inheritBudget === false ? undefined : parentBudget.budgetTokens)
      const budgetCost =
        options.maxCostUsd ?? (options.inheritBudget === false ? undefined : parentBudget.budgetCost)
      if (budgetTokens !== undefined || budgetCost !== undefined) {
        this.sessions.setBudget(childSessionId, budgetTokens, budgetCost)
      }
      if (worktree !== undefined) this.sessions.setCwd(childSessionId, worktree)
      // L-11：子智能体在运行期间周期性回读累计 cost / tokens，一旦超配额主动取消子会话，
      // 不再等 runAndWait 返回后才判超限（省掉超限后的真金白银消耗）。
      let budgetExceededInFlight = false
      const liveBudgetTimer =
        budgetTokens !== undefined || budgetCost !== undefined
          ? setInterval(() => {
              try {
                const costNow = this.sessions.costUsageOf(childSessionId)
                const tokensNow = this.sessions.tokenUsageOf(childSessionId)
                if (
                  (budgetCost !== undefined && budgetCost > 0 && costNow > budgetCost) ||
                  (budgetTokens !== undefined && budgetTokens > 0 && tokensNow > budgetTokens)
                ) {
                  budgetExceededInFlight = true
                  this.sessions.cancel(childSessionId)
                }
              } catch {
                /* 会话已清理时忽略 */
              }
            }, 150)
          : undefined
      if (liveBudgetTimer !== undefined) liveBudgetTimer.unref?.()
      let result: { childSessionId: string; text: string; status: SubagentStatus }
      try {
        result = await waited
      } finally {
        if (liveBudgetTimer !== undefined) clearInterval(liveBudgetTimer)
      }
      if (options.role !== undefined && options.role.trim().length > 0) {
        try {
          this.sessions.rename(childSessionId, `${options.role.trim()} · ${result.text.slice(0, 24) || '子任务'}`)
        } catch {
          /* 重命名失败不影响结果 */
        }
      }
      // P2-37 / P5-2：把子会话的累计 token / 成本回传，并按配额判定。
      const tokens = this.sessions.tokenUsageOf(childSessionId)
      const cost = this.sessions.costUsageOf(childSessionId)
      const exceededTokens =
        (options.maxTokens !== undefined && tokens > options.maxTokens) ||
        (budgetExceededInFlight && budgetTokens !== undefined)
      const exceededCost =
        (options.maxCostUsd !== undefined && cost > options.maxCostUsd) ||
        (budgetExceededInFlight && budgetCost !== undefined)
      const budget = {
        tokens,
        cost,
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
        exceeded: exceededTokens || exceededCost,
      }
      if (exceededTokens || exceededCost || budgetExceededInFlight) {
        const reason = exceededTokens
          ? `子智能体超出 token 配额 ${budgetTokens}`
          : `子智能体超出成本配额 ${(options.maxCostUsd ?? budgetCost ?? 0).toFixed(4)}`
        return {
          childSessionId,
          text: `${result.text}\n（${reason}）`,
          status: 'error',
          tokens,
          cost,
          budget: { ...budget, exceeded: true },
          ...(worktree === undefined ? {} : { worktree }),
        }
      }
      return {
        ...result,
        tokens,
        cost,
        budget,
        ...(worktree === undefined ? {} : { worktree }),
      }
    } catch (error) {
      const waiter = this.waiters.get(childSessionId)
      if (waiter !== undefined) {
        clearTimeout(waiter.timer)
        this.waiters.delete(childSessionId)
      }
      // C-3：调用方取消不是失败——返回 `aborted` 而不是抛错，父会话才能
      // 把「已停止」推进到提示里，也不会触发 runAndWait 的失败重试。
      if (options.signal?.aborted === true) {
        const tokens = this.sessions.tokenUsageOf(childSessionId)
        const cost = this.sessions.costUsageOf(childSessionId)
        return {
          childSessionId,
          text: '子智能体已取消',
          status: 'aborted',
          tokens,
          cost,
          ...(worktree === undefined ? {} : { worktree }),
        }
      }
      // P4-C：把子会话 id 带到错误上，runAndWait 重试时清理孤儿会话。
      const wrapped = error instanceof Error ? error : new Error(String(error))
      ;(wrapped as { childSessionId?: string }).childSessionId = childSessionId
      throw wrapped
    }
  }

  /** P4-C：删除一条父子关系记录（重试清理失败子会话用）。 */
  private removeEntry(childSessionId: string): void {
    const before = this.entries.length
    this.entries = this.entries.filter((entry) => entry.childSessionId !== childSessionId)
    this.byChild.delete(childSessionId)
    if (this.entries.length !== before) this.persist()
  }

  /** 建子会话：写父子关系目录 + 广播带 origin 的 host/session-added。 */
  private createChild(
    parentSessionId: string,
    childSessionId: string,
    text: string,
    meta?: { parentToolCallId?: string; role?: string; model?: { provider: string; model: string }; runId?: string },
  ): SubagentEntry {
    if (this.sessionExists(childSessionId)) {
      throw new RpcFailure('session-conflict', `session "${childSessionId}" already exists`, {
        sessionId: childSessionId,
        requestedCwd: '',
        existingCwd: '',
      })
    }
    const parent = this.sessions.list().items.find((item) => item.sessionId === parentSessionId)
    // C-8：子级深度 = 父级深度 + 1，并在创建会话时一并落盘
    // （`SessionRecord.delegationDepth`），重启后仍受 `maxAgentDepth` 约束。
    const depth = getAgentDepth(parentSessionId) + 1
    const created = parent?.cwd
      ? this.sessions.create({ sessionId: childSessionId, cwd: parent.cwd, delegationDepth: depth })
      : this.sessions.create({ sessionId: childSessionId, workspaceId: 'default', delegationDepth: depth })
    setAgentDepth(childSessionId, depth)
    this.sessions.rememberDepth(childSessionId, depth)
    this.sessions.setSubagentCaps(created.sessionId, {
      ...(meta?.role !== undefined ? { role: meta.role } : {}),
      mode: 'continuable',
    })
    const childCwd = parent?.cwd ?? ''

    // 带 `# 角色 / # 上下文 / # 任务` 头的完整 prompt 取「# 任务」正文作为干净标签，避免标题全是「# 角色 你是…」。
    const marker = '# 任务\n'
    const markerIdx = text.lastIndexOf(marker)
    const taskBody = markerIdx >= 0 ? text.slice(markerIdx + marker.length) : text

    const now = Date.now()
    const entry: SubagentEntry = {
      parentSessionId,
      childSessionId: created.sessionId,
      mode: 'continuable',
      label: truncateLabel(taskBody),
      status: 'running',
      hasChildren: false,
      createdAt: now,
      updatedAt: now,
      depth,
      runId: meta?.runId ?? newSubagentRunId(),
      ...(meta?.role !== undefined ? { role: meta.role } : {}),
      ...(meta?.model !== undefined ? { model: meta.model } : {}),
      ...(meta?.parentToolCallId !== undefined ? { parentToolCallId: meta.parentToolCallId } : {}),
    }
    this.entries.push(entry)
    this.byChild.set(entry.childSessionId, entry)
    this.persist()
    this.syncTask(entry)

    // 框架语义：子会话建立广播带 origin / parentSessionId 的 host 帧。
    eventBus.publishHost('host/session-added', {
      type: 'host/session-added',
      sessionId: entry.childSessionId,
      blank: true,
      parentSessionId,
      origin: 'subagent',
      ...(childCwd.length > 0 ? { cwd: childCwd } : {}),
    })

    // C-11：subagent/start 在 host/session-added 之后发出，避免侧栏先收到未知子会话帧。
    const startEvent = this.sessions.appendExternal(entry.parentSessionId, 'subagent/start', {
      runId: entry.runId,
      childSessionId: entry.childSessionId,
      parentSessionId: entry.parentSessionId,
      mode: entry.mode,
      label: entry.label,
      provider: entry.model?.provider ?? '',
      model: entry.model?.model ?? '',
    })
    eventBus.publishMux('session/event', { type: 'session/event', sessionId: entry.parentSessionId, event: startEvent })
    return entry
  }

  /** 子智能体调试视图（P4-11）：条目 + 事件 + 工具调用 + token。 */
  trace(childSessionId: string): {
    entry: SubagentEntry
    events: unknown[]
    toolCalls: Array<{ callId: string; name: string; arguments: unknown }>
    tokens: number
    /** P4-11：累计成本（USD）。 */
    cost: number
    /** P4-11：从创建到最近一次更新的耗时（毫秒）。 */
    durationMs: number
    /** P4-11：当前状态。 */
    status: SubagentStatus
    /** P5-2：子会话的回合预算（继承自父会话 / 显式设置）。 */
    budget: { budgetTokens?: number; budgetCost?: number }
  } {
    const entry = this.byChild.get(childSessionId)
    if (entry === undefined) {
      throw new RpcFailure('subagent-not-found', `subagent "${childSessionId}" not found`, { childSessionId })
    }
    const { events } = this.sessions.history(childSessionId)
    const toolCalls: Array<{ callId: string; name: string; arguments: unknown }> = []
    for (const item of events) {
      if (item.event.type !== 'tool/call') continue
      const data = item.event.data as { callId?: unknown; name?: unknown; arguments?: unknown }
      toolCalls.push({
        callId: String(data.callId ?? ''),
        name: String(data.name ?? ''),
        arguments: data.arguments ?? {},
      })
    }
    return {
      entry: { ...entry },
      events: events.map((item) => item.event),
      toolCalls,
      tokens: this.sessions.tokenUsageOf(childSessionId),
      cost: this.sessions.costUsageOf(childSessionId),
      budget: this.sessions.budget(childSessionId),
      durationMs: Math.max(0, entry.updatedAt - entry.createdAt),
      status: entry.status,
    }
  }

  /** 把子会话提升为独立会话（P4-13）：解除父子关系，保留会话本身。 */
  promote(childSessionId: string): { promoted: true } {
    const entry = this.byChild.get(childSessionId)
    if (entry === undefined) {
      throw new RpcFailure('subagent-not-found', `subagent "${childSessionId}" not found`, { childSessionId })
    }
    this.entries = this.entries.filter((item) => item.childSessionId !== childSessionId)
    this.byChild.delete(childSessionId)
    this.persist()
    eventBus.publishHost('host/session-added', {
      type: 'host/session-added',
      sessionId: childSessionId,
      blank: false,
      origin: 'promoted',
    })
    return { promoted: true }
  }

  /**
   * 统一停止：取消某会话名下所有仍在运行的后代子会话（含孙级、以及不由
   * `runAndWait` 等待的后台 continuable 子会话）。父会话 `onCancel` 调用。
   */
  cancelDescendants(parentSessionId: string): { cancelled: number } {
    const descendants = new Set<string>([parentSessionId])
    let changed = true
    while (changed) {
      changed = false
      for (const entry of this.entries) {
        if (descendants.has(entry.parentSessionId) && !descendants.has(entry.childSessionId)) {
          descendants.add(entry.childSessionId)
          changed = true
        }
      }
    }
    descendants.delete(parentSessionId)
    const runningNow = new Set(
      this.sessions
        .list()
        .items.filter((item) => item.running)
        .map((item) => item.sessionId),
    )
    let cancelled = 0
    for (const entry of this.entries) {
      if (!descendants.has(entry.childSessionId)) continue
      if (entry.status !== 'running' && !runningNow.has(entry.childSessionId)) continue
      void this.sessions.cancel(entry.childSessionId)
      entry.status = 'aborted'
      entry.updatedAt = Date.now()
      this.syncTask(entry)
      cancelled += 1
    }
    if (cancelled > 0) this.persist()
    return { cancelled }
  }

  /** 委派卡实时详情读面（自定义 RPC，不走严格 `subagent.list` schema，可携带角色/模型/token/进度）。 */
  details(parentSessionId: string): {
    items: Array<{
      childSessionId: string
      parentSessionId: string
      label: string
      role: string
      model: string
      provider: string
      status: SubagentStatus
      activity: SubagentActivity
      tokens: number
      cost: number
      turn?: number
      parentToolCallId: string
      createdAt: number
      updatedAt: number
      durationMs: number
      text: string
      finalText: string
      hasChildren: boolean
    }>
  } {
    this.requireParent(parentSessionId)
    const runningNow = new Set(
      this.sessions
        .list()
        .items.filter((item) => item.running)
        .map((item) => item.sessionId),
    )
    const items = this.entries
      .filter((entry) => entry.parentSessionId === parentSessionId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((entry) => {
        const isLive = entry.status === 'running' || runningNow.has(entry.childSessionId)
        const selection = this.sessions.currentSelection(entry.childSessionId)
        const progress = isLive ? this.liveProgressOf(entry.childSessionId) : { text: '', turn: undefined }
        const latestText = isLive
          ? (progress.text || this.finalTextOf(entry.childSessionId))
          : entry.finalText ?? ''
        const finalText = entry.finalText ?? ''
        const turnValue = isLive ? (progress.turn ?? entry.turn) : entry.turn
        return {
          childSessionId: entry.childSessionId,
          parentSessionId: entry.parentSessionId,
          label: entry.label,
          role: entry.role ?? '',
          model: entry.model?.model ?? selection?.model ?? '',
          provider: entry.model?.provider ?? selection?.provider ?? '',
          status: entry.status,
          activity: (runningNow.has(entry.childSessionId) ? 'running' : 'inactive') as SubagentActivity,
          tokens: this.sessions.tokenUsageOf(entry.childSessionId),
          cost: this.sessions.costUsageOf(entry.childSessionId),
          ...(turnValue === undefined ? {} : { turn: turnValue }),
          parentToolCallId: entry.parentToolCallId ?? '',
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          durationMs: Math.max(0, (isLive ? Date.now() : entry.updatedAt) - entry.createdAt),
          text: latestText,
          finalText,
          hasChildren: entry.hasChildren || this.entries.some((other) => other.parentSessionId === entry.childSessionId),
        }
      })
    return { items }
  }

  /** 运行中的实时进度正文（当前回合最近一段 assistant/chunk text-delta 累计，无增量时为空串）。 */
  private liveProgressOf(childSessionId: string): { text: string; turn?: number } {
    try {
      const { events } = this.sessions.history(childSessionId)
      let currentTurn: number | undefined
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]?.event
        if (event?.type === 'turn/start') {
          const turn = (event.data as { turn?: unknown } | undefined)?.turn
          if (typeof turn === 'number') currentTurn = turn
          break
        }
      }
      const parts: string[] = []
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]?.event
        if (event === undefined) continue
        if (currentTurn !== undefined) {
          if (event.type === 'turn/start') break
          const dataTurn = (event.data as { turn?: unknown } | undefined)?.turn
          if (typeof dataTurn === 'number' && dataTurn < currentTurn) break
        }
        if (event.type === 'assistant/message') break
        if (event.type !== 'assistant/chunk') continue
        const chunk = (event.data as { chunk?: { type?: string; text?: unknown } } | undefined)?.chunk
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') parts.push(chunk.text)
      }
      return { text: parts.reverse().join(''), ...(currentTurn === undefined ? {} : { turn: currentTurn }) }
    } catch {
      return { text: '' }
    }
  }

  interrupt(parentSessionId: string, childSessionId: string): { accepted: true } {
    this.requireParent(parentSessionId)
    const entry = this.requireDescendant(parentSessionId, childSessionId)
    void this.sessions.cancel(childSessionId)
    entry.updatedAt = Date.now()
    this.persist()
    return { accepted: true }
  }

  /** P4-5：直接子 + 全部后代（扁平，带 depth）。 */
  listDescendants(parentSessionId: string): {
    entries: Array<{
      childSessionId: string
      parentSessionId: string
      depth: number
      label: string
      status: SubagentStatus
      mode: SubagentMode
      hasChildren: boolean
    }>
  } {
    this.requireParent(parentSessionId)
    const out: Array<{
      childSessionId: string
      parentSessionId: string
      depth: number
      label: string
      status: SubagentStatus
      mode: SubagentMode
      hasChildren: boolean
    }> = []
    const walk = (parent: string, depth: number): void => {
      for (const entry of this.entries) {
        if (entry.parentSessionId !== parent) continue
        out.push({
          childSessionId: entry.childSessionId,
          parentSessionId: entry.parentSessionId,
          depth,
          label: entry.label,
          status: entry.status,
          mode: entry.mode,
          hasChildren: this.entries.some((other) => other.parentSessionId === entry.childSessionId),
        })
        walk(entry.childSessionId, depth + 1)
      }
    }
    walk(parentSessionId, 1)
    return { entries: out }
  }

  /** P4-5：向已有子会话（或其后代）追加一轮 followup。 */
  send(parentSessionId: string, childSessionId: string, content: unknown): { messageId: string } {
    this.requireParent(parentSessionId)
    this.requireDescendant(parentSessionId, childSessionId)
    const text = extractText(content)
    if (text.trim().length === 0) {
      throw new RpcFailure('bad-request', 'content is required', { issues: ['content is required'] })
    }
    const entry = this.byChild.get(childSessionId)
    if (entry === undefined) {
      throw new RpcFailure('subagent-not-found', `subagent "${childSessionId}" not found`, { childSessionId })
    }
    const messageId = newMessageId()
    void this.sessions
      .prompt(childSessionId, { mode: 'queue', content: [{ type: 'text', text }] })
      .catch((error: unknown) => {
        console.error(`[wexora-server] subagent "${childSessionId}" followup 回合失败：`, error)
      })
    entry.status = 'running'
    entry.updatedAt = Date.now()
    this.persist()
    this.syncTask(entry)
    return { messageId }
  }

  /** P4-5：子智能体向父会话报告（子 → 父）。 */
  report(childSessionId: string, text: string): { reported: true; parentSessionId: string } {
    const entry = this.byChild.get(String(childSessionId ?? '').trim())
    if (entry === undefined) {
      throw new RpcFailure('subagent-not-found', `subagent "${childSessionId}" not found`, { childSessionId })
    }
    const body = String(text ?? '').trim()
    const event = this.sessions.appendExternal(entry.parentSessionId, 'subagent/report', {
      childSessionId: entry.childSessionId,
      parentSessionId: entry.parentSessionId,
      text: body,
    })
    eventBus.publishMux('session/event', {
      type: 'session/event',
      sessionId: entry.parentSessionId,
      event,
    })
    return { reported: true, parentSessionId: entry.parentSessionId }
  }

  /** P4-11：按子智能体聚合用量（token / 成本 / 耗时 / 状态）。 */
  usageBySubagent(parentSessionId: string): {
    agents: Array<{
      childSessionId: string
      label: string
      status: SubagentStatus
      tokens: number
      cost: number
      durationMs: number
      turn?: number
      budget: { budgetTokens?: number; budgetCost?: number }
    }>
    totals: { agents: number; tokens: number; cost: number; durationMs: number; failed: number }
  } {
    this.requireParent(parentSessionId)
    const agents = this.entries
      .filter((entry) => entry.parentSessionId === parentSessionId)
      .map((entry) => ({
        childSessionId: entry.childSessionId,
        label: entry.label,
        status: entry.status,
        tokens: this.sessions.tokenUsageOf(entry.childSessionId),
        cost: this.sessions.costUsageOf(entry.childSessionId),
        durationMs: Math.max(0, entry.updatedAt - entry.createdAt),
        budget: this.sessions.budget(entry.childSessionId),
        ...(entry.turn === undefined ? {} : { turn: entry.turn }),
      }))
    const totals = agents.reduce(
      (acc, item) => {
        acc.tokens += item.tokens
        acc.cost += item.cost
        acc.durationMs += item.durationMs
        if (item.status === 'error' || item.status === 'aborted') acc.failed += 1
        return acc
      },
      { agents: agents.length, tokens: 0, cost: 0, durationMs: 0, failed: 0 },
    )
    return { agents, totals }
  }
}

/**
 * C-10：动态双层并发闸门（全局上限 ∩ 父会话上限）。
 * - 上限支持热读 provider（settings `agent-subagents` / 预设 `subagents.maxConcurrent`）；
 * - FIFO 队列里跳过「本父会话已满但其他父会话仍有额度」的任务，避免跨父会话队头阻塞；
 * - 排队期间随 AbortSignal 立即取消；release() 与定时兜底都会唤醒可运行项。
 */
export class DynamicSemaphore {
  private activeTotal = 0
  private readonly activeByKey = new Map<string, number>()
  private readonly queue: Array<{ key: string; run: () => void; cancel: () => void }> = []
  private pumpTimer: ReturnType<typeof setInterval> | undefined

  constructor(
    private defaultMax: number,
    private readonly limits: { globalMax?: () => number | undefined; keyMax?: (key: string) => number | undefined } = {},
  ) {}

  private effectiveGlobalMax(): number {
    const raw = this.limits.globalMax?.() ?? this.defaultMax
    return Number.isFinite(raw) && raw >= 1 ? Math.max(1, Math.floor(raw)) : 4
  }

  private effectiveKeyMax(key: string): number {
    const global = this.effectiveGlobalMax()
    const specific = this.limits.keyMax?.(key)
    if (specific !== undefined && Number.isFinite(specific) && specific >= 1) {
      return Math.min(global, Math.floor(specific))
    }
    return global
  }

  private canStart(key: string): boolean {
    if (this.activeTotal >= this.effectiveGlobalMax()) return false
    return (this.activeByKey.get(key) ?? 0) < this.effectiveKeyMax(key)
  }

  setDefaultMax(n: number): void {
    if (Number.isFinite(n) && n >= 1) this.defaultMax = Math.max(1, Math.floor(n))
    this.pump()
  }

  async acquire(key: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) throw new Error('subagent-aborted')
    if (this.canStart(key)) {
      this.activeTotal += 1
      this.activeByKey.set(key, (this.activeByKey.get(key) ?? 0) + 1)
      return
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        key,
        run: () => {
          if (signal !== undefined) signal.removeEventListener('abort', entry.cancel)
          this.activeTotal += 1
          this.activeByKey.set(key, (this.activeByKey.get(key) ?? 0) + 1)
          resolve()
        },
        cancel: () => {
          const idx = this.queue.indexOf(entry)
          if (idx >= 0) this.queue.splice(idx, 1)
          this.stopTimerIfIdle()
          reject(new Error('subagent-aborted'))
        },
      }
      if (signal !== undefined) signal.addEventListener('abort', entry.cancel, { once: true })
      this.queue.push(entry)
      this.ensureTimer()
    })
  }

  release(key: string): void {
    this.activeTotal = Math.max(0, this.activeTotal - 1)
    this.activeByKey.set(key, Math.max(0, (this.activeByKey.get(key) ?? 0) - 1))
    this.pump()
  }

  pump(): void {
    // 按 FIFO 顺序扫描，能启动的立即启动（不同 key 额度互不挤占）。
    for (let i = 0; i < this.queue.length;) {
      const entry = this.queue[i]!
      if (!this.canStart(entry.key)) {
        i += 1
        continue
      }
      this.queue.splice(i, 1)
      entry.run()
    }
    this.stopTimerIfIdle()
  }

  private ensureTimer(): void {
    if (this.pumpTimer !== undefined) return
    this.pumpTimer = setInterval(() => this.pump(), 250)
    this.pumpTimer.unref?.()
  }

  private stopTimerIfIdle(): void {
    if (this.queue.length === 0 && this.pumpTimer !== undefined) {
      clearInterval(this.pumpTimer)
      this.pumpTimer = undefined
    }
  }
}

/** X-8：按 token 预算裁剪父 transcript，并整段保留最近一条用户纠正。 */
function trimParentTranscript(text: string, maxTokens: number, maxChars?: number): string {
  const segments = text.split(/\n{2,}/).map((seg) => seg.trim()).filter((seg) => seg.length > 0)
  let correctionIdx = -1
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (/^(用户|user|human)\s*[:：]/i.test(segments[i]!)) {
      correctionIdx = i
      break
    }
  }
  const kept = new Set<number>()
  let used = 0
  if (correctionIdx >= 0) {
    kept.add(correctionIdx)
    used += estimateTokens(segments[correctionIdx]!)
  }
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (kept.has(i)) continue
    const tokens = estimateTokens(segments[i]!)
    if (used + tokens > maxTokens && kept.size > 0) continue
    kept.add(i)
    used += tokens
  }
  const picked = [...kept].sort((a, b) => a - b).map((i) => segments[i]!).join('\n\n')
  const out = picked.length > 0 ? picked : text
  return maxChars !== undefined && maxChars > 0 ? out.slice(-maxChars) : out
}

/** 从 content block 数组里取正文（与 session.prompt 的文本提取同语义）。 */
function extractText(content: unknown): string {  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part) =>
        part !== null &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => (part as { text: string }).text)
    .join('')
}
