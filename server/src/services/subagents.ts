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
      })
      .catch((error: unknown) => {
        console.error(`[wexora-server] subagent "${childSessionId}" 回合失败：`, error)
      })
    entry.status = 'running'
    entry.updatedAt = Date.now()
    this.persist()
    return { messageId }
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

  interrupt(parentSessionId: string, childSessionId: string): { accepted: true } {
    this.requireParent(parentSessionId)
    const entry = this.requireChild(parentSessionId, childSessionId)
    void this.sessions.cancel(childSessionId)
    entry.updatedAt = Date.now()
    this.persist()
    return { accepted: true }
  }
}

/** 从 content block 数组里取正文（与 session.prompt 的文本提取同语义）。 */
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return ''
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
