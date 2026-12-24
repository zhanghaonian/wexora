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
import { getSessionAccessMode, setAgentDepth, setSessionAccessMode } from './toolPermissions.js'
import { createWorktree } from './worktree.js'
import type { TaskCenter } from './taskCenter.js'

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
  /** 并发上限：同时运行的子智能体数量。 */
  private readonly semaphore = new Semaphore(4)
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

  constructor(private readonly sessions: SessionService) {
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
      status: entry.status,
      text: (entry.finalText ?? '').slice(0, 2_000),
    })
    eventBus.publishMux('session/event', {
      type: 'session/event',
      sessionId: entry.parentSessionId,
      event: progress,
    })
    this.emitParentResult(entry)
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

    let entry = this.byChild.get(childSessionId)
    if (entry === undefined || entry.parentSessionId !== parentSessionId) {
      entry = this.createChild(parentSessionId, childSessionId, text)
    }

    const messageId = newMessageId()
    // 复用父会话同一个 SessionService：executor / 增强面完全一致。
    void this.sessions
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
      })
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
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await this.semaphore.acquire()
      try {
        return await this.runOnce(parentSessionId, prompt, options)
      } catch (error) {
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
        this.semaphore.release()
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
    const childSessionId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    // P1-18：默认超时从 120s 提到 600s。之前 `npm install && npm test`
    // 必然在 2 分钟被砍；真实实现任务经常需要更久。
    const timeoutMs = options.timeoutMs ?? 600_000
    if (options.depth !== undefined) setAgentDepth(childSessionId, options.depth)
    // P0-5：子会话继承父会话的访问模式。之前子会话回落到默认 workspace-write，
    // 只读父会话可以派出会写文件的子代理。
    setSessionAccessMode(childSessionId, getSessionAccessMode(parentSessionId))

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
      header.push(`# 上下文\n${options.context.trim().slice(-8_000)}`)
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
      this.prompt(
        parentSessionId,
        childSessionId,
        'continuable',
        [{ type: 'text', text: fullPrompt }],
        undefined,
        options.selection,
      )
      // 子会话已由 prompt 同步创建，这里再设置工具面 / cwd。
      // P1-8：能力交集结果一次性写进子会话（工具面 / 写范围）。
      this.sessions.setSubagentCaps(childSessionId, {
        ...(options.toolAllowlist === undefined ? {} : { tools: options.toolAllowlist }),
        ...(options.writeScope === undefined ? {} : { writeScope: options.writeScope }),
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
      const result = await waited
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
      const exceededTokens = options.maxTokens !== undefined && tokens > options.maxTokens
      const exceededCost = options.maxCostUsd !== undefined && cost > options.maxCostUsd
      const budget = {
        tokens,
        cost,
        ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
        exceeded: exceededTokens || exceededCost,
      }
      if (exceededTokens || exceededCost) {
        const reason = exceededTokens
          ? `子智能体超出 token 配额 ${options.maxTokens}`
          : `子智能体超出成本配额 ${options.maxCostUsd?.toFixed(4)}`
        return {
          childSessionId,
          text: `${result.text}\n（${reason}）`,
          status: 'error',
          tokens,
          cost,
          budget,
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
  private createChild(parentSessionId: string, childSessionId: string, text: string): SubagentEntry {
    if (this.sessionExists(childSessionId)) {
      throw new RpcFailure('session-conflict', `session "${childSessionId}" already exists`, {
        sessionId: childSessionId,
        requestedCwd: '',
        existingCwd: '',
      })
    }
    const parent = this.sessions.list().items.find((item) => item.sessionId === parentSessionId)
    const created = parent?.cwd
      ? this.sessions.create({ sessionId: childSessionId, cwd: parent.cwd })
      : this.sessions.create({ sessionId: childSessionId, workspaceId: 'default' })
    const childCwd = parent?.cwd ?? ''

    const now = Date.now()
    const entry: SubagentEntry = {
      parentSessionId,
      childSessionId: created.sessionId,
      mode: 'continuable',
      label: truncateLabel(text),
      status: 'running',
      hasChildren: false,
      createdAt: now,
      updatedAt: now,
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

/** 简单并发信号量（P4-08）。 */
class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1
      return
    }
    await new Promise<void>((resolve) => this.queue.push(resolve))
    this.active += 1
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.queue.shift()
    if (next !== undefined) next()
  }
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
