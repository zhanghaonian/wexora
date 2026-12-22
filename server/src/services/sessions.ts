/**
 * session 域：会话与消息事件。
 *
 * 对齐框架的 sessionSummary / sessionEvent：会话是一串带 seq 的事件，
 * history 返回事件窗口，运行态由 session.prompt 驱动。
 *
 * 事件词汇与宿主（`dsh-agent-loop`）一致，前端 Conversation Definitions
 * 直接折叠渲染：
 *   turn/start · step/start · user/message · assistant/chunk · assistant/message
 *   · tool/call · tool/result · step/end · turn/end
 * 会话面帧走 mux（`session/event`），host 面帧（session-added / session-status）
 * 走 host 流。
 *
 * 持久化：`data/sessions.json`。事件按 seq 递增；同一会话的 prompt 串行化，
 * 避免并发写乱序。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { parseArguments } from '../llm/executor.js'
import { clearSessionApprovals, isJsonMode, permissionOf, runWithToolSignal } from './toolPermissions.js'
import { redactSecrets, redactValue } from '../utils/redact.js'
import { recordToolCall } from './toolStats.js'
import { estimateCost } from '../llm/pricing.js'
import { recordUsage } from './usage.js'
import { recordTurn, recordError } from './metrics.js'
import { delay as retryDelay, isCircuitOpen, recordToolOutcome, retryDecision } from './toolRetry.js'

export interface SessionEvent {
  type: string
  seq: number
  time: number
  data: unknown
  /** 引用此前的事件 seq（如 tool/result 引用 tool/call）。 */
  sourceEventSeqs?: number[]
  /** 表面操作：append 表示追加到人类可见 transcripts。 */
  surfaceOp?: 'append' | 'replace'
  ignorable?: true
}

export interface SessionRecord {
  sessionId: string
  title: string
  /**
   * 标题是否仍是「用户首句前 40 字」的自动回退。首轮回复后 LLM 生成标题时置
   * false；用户显式重命名后置 false，之后不再被自动生成覆盖。
   */
  titleAuto?: boolean
  workspaceId: string
  cwd: string
  agentPreset?: string
  messages: Array<{ role: string; content: string; time: number }>
  events: SessionEvent[]
  seq: number
  updatedAt: number
  createdAt: number
  running: boolean
  blank: boolean
  model?: { provider: string; model: string; reasoningEffort?: string }
  /** 最近一次已关闭的 turn 编号（下一个 turn = +1）。 */
  turn?: number
  /**
   * 最近一次**成功完成**的回合留给 LLM 的完整上下文（OpenAI 形状，含
   * tool_calls / tool_call_id）。跨回合的多轮对话必须靠它：`session.prompt`
   * 的 wire 只带本轮内容，前端不会重发历史。失败 / 被中止的回合不写，
   * 避免把「tool_calls 没有对应 tool 结果」的半截上下文喂给下一轮。
   */
  llmMessages?: LlmMessage[]
  /**
   * 上下文压缩摘要：旧回合被裁剪时由 LLM 生成的摘要，下一轮作为
   * system 片段注入。与 `llmMessages` 分开存，避免摘要被再次裁剪。
   */
  historySummary?: string
  /** 创建该会话时的系统提示版本（审计 / 回归用）。 */
  promptVersion?: string
  /** 会话状态机：idle / running / waiting-approval / error。 */
  state?: 'idle' | 'running' | 'waiting-approval' | 'error'
  /** 回合检查点（最近 10 个），用于回滚到某次用户输入之前。 */
  checkpoints?: SessionCheckpoint[]
  /** 子智能体工具面裁剪：非空时只允许这些工具。 */
  toolAllowlist?: string[]
  /** 最近一个回合累计的输出 token（子智能体配额用）。 */
  turnTokens?: number
  /** 附件（P7-01 / P7-02）。 */
  attachments?: Array<{ id: string; name: string; mimeType: string; size: number; path: string }>
  /** 会话管理（P8-02）。 */
  pinned?: boolean
  starred?: boolean
  tags?: string[]
  /** 分享（P8-04）。 */
  share?: { token: string; createdAt: number; expiresAt?: number }
}

export interface SessionCheckpoint {
  id: string
  createdAt: number
  turn: number
  messagesLength: number
  seq: number
  llmMessages: LlmMessage[]
  historySummary?: string
}

export interface SessionSummary {
  sessionId: string
  updatedAt: number
  running: boolean
  blank: boolean
  parentSessionId?: string
  cwd?: string
  agentPreset?: string
  /**
   * 标题投影基线：前端列表 / 会话头读 `projectionStore('title')`，而该存储由
   * `session.list` 的 projections 块播种（见 runtime `refreshList`）。缺了它，
   * 重启后标题会退回目录名 / 会话 id。
   */
  projections?: { asOfSeq: number; values: Record<string, unknown> }
}

/** 首轮标题生成器：由 index.ts 用 `runLlm` 装配；返回空串表示放弃（回退首句）。 */
export interface SessionTitleGenerator {
  (input: { sessionId: string; text: string; provider: string; model: string }): Promise<string | undefined>
}

/** 一次工具调用请求（LLM 返回的 tool_calls 项）。 */
export interface ToolCall {
  id: string
  name: string
  /** 原始 JSON 字符串（模型直出）或已解析的对象（executor 归一化后）。 */
  arguments: string | Record<string, unknown>
}

/** 工具执行结果（流式执行时先缓存，等 assistant/message 后按顺序回灌）。 */
interface ToolExecResult {
  call: ToolCall
  callEvent: SessionEvent
  toolContent: string
  isError: boolean
}

/** 助手内容块（与框架 content block 同形；tool-call 的 arguments 是原始 JSON 字符串）。 */
export type AssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

/** LLM 流式 chunk（与框架 BlockAssembler 的输入同形）。 */
export type LlmChunk =
  | { type: 'block-start'; index: number; blockType: AssistantBlock['type'] }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: AssistantBlock }
  | { type: 'usage'; usage: Record<string, unknown> }
  | { type: 'finish'; reason: { kind: 'stop' | 'max-tokens' | 'error' | 'aborted'; code?: string; message?: string } }

/**
 * 一轮对话里的一条消息。工具循环会额外带 OpenAI 形状的 `tool_calls`
 * （assistant 轮）与 `tool_call_id`（tool 结果轮）。
 */
export interface LlmMessage {
  role: string
  content: string
  /** 多模态图片（P7-01）：base64 + mimeType。 */
  images?: Array<{ data: string; mimeType: string }>
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

export interface SessionLlmRequest {
  provider: string
  model: string
  messages: LlmMessage[]
  signal?: AbortSignal
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  reasoningEffort?: string
  /** JSON 输出模式（OpenAI 兼容协议的 response_format=json_object）。 */
  jsonMode?: boolean
}

/** LLM 执行器：由上层注入（index.ts 装配真实的适配层）。 */
export interface LlmExecutor {
  chatStream(request: SessionLlmRequest): AsyncGenerator<LlmChunk>
}

/** 会话可选的增强面：技能注入、记忆注入、Agent 预设、工具执行。 */
export interface SessionEnhancements {
  /** 按本轮输入生成技能提示片段（返回空串表示没命中）。`workspacePath` 让工作区本地技能参与。 */
  skillsPrompt: (text: string, workspacePath?: string) => string
  /** 按本轮输入生成长期记忆片段（返回空串表示没有相关记忆）。 */
  memoryPrompt?: (sessionId: string, text: string, workspaceId?: string) => string
  /** 取会话绑定的 Agent 预设正文。 */
  agentPreset: (sessionId: string) => string | undefined
  /** 工具执行器（agent 工具循环用）。失败以 `isError` 返回，不抛飞。 */
  tools: {
    run: (
      sessionId: string,
      name: string,
      args: Record<string, unknown>,
    ) => Promise<{ content?: string; output?: unknown; isError?: boolean; error?: { code?: string; message?: string } }>
  }
  /** 工具清单（供 LLM 选择）。`text` 是本轮输入，`workspacePath` 供技能 allowed-tools 收缩。 */
  toolList: (text: string, workspacePath?: string) => Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  /**
   * 每轮 `turn/start` 之后调用（用于清空上一轮的会话级投影，如 `todos`）。
   * 注意：这里发投影帧要与 `turn/start` 事件同流，客户端按 seq 水位收敛。
   */
  onTurnStart?: (sessionId: string) => void
  /**
   * 会话被取消时调用（`session.cancel` / 子智能体 interrupt）。
   * 用于撤销挂起的问答 / 工具审批，否则工具循环会等到 10 分钟超时。
   */
  onCancel?: (sessionId: string) => void
  /**
   * 目标循环：回合结束后返回下一轮 prompt（或 undefined 表示停止）。
   * 由 index.ts 接到 GoalService；达到 maxGoalRounds / 目标非 active 时停止。
   */
  goalLoop?: (sessionId: string) => string | undefined
  /**
   * 上下文压缩：把被裁剪的旧消息交给 LLM 生成摘要。
   * 返回空串表示放弃（保留原截断行为）。
   */
  summarize?: (sessionId: string, messages: LlmMessage[]) => Promise<string>
  /**
   * 模型路由：按本轮输入 / 工具面选择实际使用的模型。
   * 返回 undefined 表示沿用会话选择。
   */
  routeSelection?: (input: {
    content: string
    tools: string[]
    primary: { provider: string; model: string; reasoningEffort?: string }
  }) => { provider: string; model: string; reasoningEffort?: string } | undefined
  /**
   * 完成后自评：回合里有工具调用时调用，返回一段反思文本。
   * 返回空串 / undefined 表示不记录。
   */
  reflect?: (sessionId: string, transcript: string) => Promise<string | undefined>
  /** 回合结束后抽取候选长期记忆（启发式，不调用 LLM）。 */
  memoryExtract?: (sessionId: string, messages: Array<{ role: string; content: string }>) => void
}

// ------------------------------------------------------------------ 消息构造

let messageCounter = 0

function newMessageId(): string {
  messageCounter += 1
  return `m-${Date.now().toString(36)}-${messageCounter.toString(36)}`
}

function createUserMessage(content: AssistantBlock[], source: Record<string, unknown>): Record<string, unknown> {
  return { id: newMessageId(), role: 'user', content, source }
}

function createAssistantMessage(
  content: AssistantBlock[],
  source: { provider: string; model: string },
): Record<string, unknown> {
  return { id: newMessageId(), role: 'assistant', content, source: { kind: 'model', ...source } }
}

function createToolResultMessage(callId: string, content: AssistantBlock[], isError: boolean): Record<string, unknown> {
  return {
    id: newMessageId(),
    role: 'user',
    content: [{ type: 'tool-result', toolCallId: callId, content, isError }],
    source: { kind: 'tool', callId },
  }
}

function textBlock(text: string): AssistantBlock {
  return { type: 'text', text }
}

// ------------------------------------------------------------------ 服务

export class SessionService {
  private readonly file = path.join(ensureDataDir(), 'sessions.json')
  /**
   * 会话分片目录：`sessions/<sessionId>.json` 存完整记录（事件 / 消息 /
   * llmMessages），`sessions.json` 只存摘要索引。长会话不再每次全量重写
   * 所有会话，只写当前变动的分片。
   */
  private readonly shardDir = path.join(ensureDataDir(), 'sessions')
  private records: SessionRecord[] = []
  /** 本次持久化需要写回分片的会话。 */
  private readonly dirty = new Set<string>()
  private readonly running = new Map<string, AbortController>()
  private readonly locks = new Map<string, Promise<unknown>>()
  /** 正在生成 LLM 标题的会话（避免同一会话重复发起）。 */
  private readonly generatingTitles = new Set<string>()
  /**
   * 已被 `cancel()` 主动收束的 turn（sessionId -> turn）。
   * `cancel` 会立即发一条 `turn/end`（回合可能还挂在审批 / 问答上，不能等），
   * 这里记一笔，回合自身收尾时就不会再发第二条。
   */
  private readonly closedTurns = new Map<string, number>()

  constructor(
    private readonly executor: LlmExecutor | undefined,
    private readonly enhancements?: SessionEnhancements,
    /** 默认模型选择（设置里的 `agent-default-model`）；缺省返回 undefined。 */
    private readonly defaultSelection?: () => { provider: string; model: string; reasoningEffort?: string } | undefined,
    /** 会话建立后挂到工作区（工作区列表靠 sessionIds 分组）。 */
    private readonly attach?: (workspaceId: string | undefined, sessionId: string) => void,
    /** 工作区 id -> 目录：会话要带上 cwd，框架的 composer 靠它判断「已绑定」。 */
    private readonly workspacePath?: (workspaceId: string | undefined) => string | undefined,
    /** 首轮回复后的 LLM 标题生成器（异步、失败静默回退首句）。 */
    private readonly titleGenerator?: SessionTitleGenerator,
  ) {
    this.load()
  }

  private shardFile(sessionId: string): string {
    return path.join(this.shardDir, `${sessionId}.json`)
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { sessions?: Array<SessionRecord | SessionSummary> }
      const rows = parsed.sessions ?? []
      // 旧格式：sessions.json 里是完整记录（带 events）。迁移到分片。
      const legacy = rows.some((row) => Array.isArray((row as SessionRecord).events))
      if (legacy) {
        this.records = rows as SessionRecord[]
        fs.mkdirSync(this.shardDir, { recursive: true })
        for (const record of this.records) {
          safeAtomicWriteFileSync(
            this.shardFile(record.sessionId),
            JSON.stringify({ record }),
            `session-${record.sessionId}`,
          )
          this.dirty.add(record.sessionId)
        }
        this.repairRunning()
        this.persist()
        return
      }
      // 新格式：sessions.json 是摘要索引，完整记录在 sessions/<id>.json。
      this.records = []
      for (const row of rows as SessionSummary[]) {
        try {
          const shard = JSON.parse(fs.readFileSync(this.shardFile(row.sessionId), 'utf8')) as {
            record?: SessionRecord
          }
          if (shard.record !== undefined) this.records.push(shard.record)
        } catch {
          console.warn(`[wexora-server] 会话分片缺失或损坏，已跳过：${row.sessionId}`)
        }
      }
      if (this.repairRunning() > 0) this.persist()
    } catch {
      this.records = []
    }
  }

  /**
   * 上次进程被强杀 / 崩溃时，`running` 可能永久留在 true：侧栏会一直显示
   * 运行中，且新的 prompt 会排在永不结束的锁后面。启动时统一收束为
   * 非运行态；回合本身不会被恢复（恢复是后续 P1 的能力）。
   */
  private repairRunning(): number {
    let repaired = 0
    for (const record of this.records) {
      if (record.running === true) {
        record.running = false
        repaired += 1
        this.dirty.add(record.sessionId)
      }
    }
    if (repaired > 0) {
      console.warn(`[wexora-server] 启动时修复 ${repaired} 个上次异常中断的会话运行态`)
    }
    return repaired
  }

  private persist(): void {
    // 原子写 + 永不抛出：一次瞬时 EPERM（Defender 扫描 / 残留 tmp）不应让
    // 正在进行的模型回合打成 MODEL_FAILED。
    try {
      fs.mkdirSync(this.shardDir, { recursive: true })
    } catch {
      /* 目录已存在 / 只读时由下面的写分片兜底 */
    }
    // 索引只存摘要，避免长会话把 sessions.json 撑爆。
    safeAtomicWriteFileSync(
      this.file,
      JSON.stringify({ sessions: this.records.map((record) => this.summary(record)) }),
      'sessions.json',
    )
    for (const sessionId of this.dirty) {
      const record = this.records.find((item) => item.sessionId === sessionId)
      if (record === undefined) continue
      safeAtomicWriteFileSync(
        this.shardFile(sessionId),
        JSON.stringify({ record }),
        `session-${sessionId}`,
      )
    }
    this.dirty.clear()
  }

  private record(sessionId: string): SessionRecord {
    const found = this.records.find((r) => r.sessionId === sessionId)
    if (found === undefined) throw new RpcFailure('session-not-found', `session "${sessionId}" not found`, { sessionId })
    return found
  }

  /** 会话活跃时间（工作区分组按最近活跃排序用）。 */
  updatedAtOf(sessionId: string): number {
    return this.records.find((r) => r.sessionId === sessionId)?.updatedAt ?? 0
  }

  /** 会话的工作目录（文件预览器解析相对路径用）。 */
  cwdOf(sessionId: string): string | undefined {
    return this.records.find((r) => r.sessionId === sessionId)?.cwd
  }

  private summary(record: SessionRecord): SessionSummary {
    return {
      sessionId: record.sessionId,
      updatedAt: record.updatedAt,
      running: record.running,
      blank: record.blank,
      ...(record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset }),
      ...(record.cwd.length === 0 ? {} : { cwd: record.cwd }),
      // 标题走投影（与框架的 `session/title` 事件一致）：列表行与会话头都读
      // `projectionStore('title')`，重启后靠这个基线恢复。
      ...(record.title.length === 0
        ? {}
        : { projections: { asOfSeq: record.seq, values: { title: record.title } } }),
    }
  }

  /** 落库一条事件（不推送）。 */
  private append(record: SessionRecord, type: string, data: unknown, options?: { surfaceOp?: 'append' | 'replace'; sourceEventSeqs?: number[] }): SessionEvent {
    record.seq += 1
    const event: SessionEvent = {
      type,
      seq: record.seq,
      time: Date.now(),
      data,
      ...(options?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
      ...(options?.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
    }
    record.events.push(event)
    record.updatedAt = event.time
    this.dirty.add(record.sessionId)
    // 超上限时优先丢最老的 ignorable 帧；没有 ignorable 帧才丢最早的普通帧。
    if (record.events.length > MAX_SESSION_EVENTS) {
      const overflow = record.events.length - MAX_SESSION_EVENTS
      let dropped = 0
      record.events = record.events.filter((item) => {
        if (dropped < overflow && item.ignorable === true) { dropped += 1; return false }
        return true
      })
      if (record.events.length > MAX_SESSION_EVENTS) {
        record.events = record.events.slice(record.events.length - MAX_SESSION_EVENTS)
      }
    }
    return event
  }

  /** 落库并推给 mux 流（会话面帧）。 */
  private emit(record: SessionRecord, type: string, data: unknown, options?: { surfaceOp?: 'append' | 'replace'; sourceEventSeqs?: number[] }): SessionEvent {
    const event = this.append(record, type, data, options)
    // 帧载荷必须是完整的 MuxFrame（含 type 判别位），否则客户端 schema 解析失败即丢弃。
    eventBus.publishMux('session/event', { type: 'session/event', sessionId: record.sessionId, event })
    return event
  }

  list(_payload?: unknown): { items: SessionSummary[] } {
    const items = [...this.records]
      // 置顶优先，其次最近活跃（P8-02）。
      .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.updatedAt - a.updatedAt)
      .map((r) => this.summary(r))
    return { items }
  }

  search(query: string): { items: Array<{ sessionId: string; snippet: string }>; hasMore: boolean } {
    const needle = query.trim().toLowerCase()
    if (needle.length === 0) return { items: [], hasMore: false }
    const items: Array<{ sessionId: string; snippet: string }> = []
    for (const record of this.records) {
      // 全文搜索（P8-01）：标题 + 所有消息（含工具结果）。
      const haystacks = [record.title, ...record.messages.map((message) => message.content)]
      let hit = -1
      let source = ''
      for (const text of haystacks) {
        const index = text.toLowerCase().indexOf(needle)
        if (index >= 0) {
          hit = index
          source = text
          break
        }
      }
      if (hit < 0) continue
      const start = Math.max(0, hit - 40)
      const snippet = source.slice(start, start + 200)
      items.push({ sessionId: record.sessionId, snippet: truncate(snippet, 240) })
      if (items.length >= 20) break
    }
    return { items, hasMore: false }
  }

  create(payload: { workspaceId?: string; cwd?: string; sessionId?: string; agentPreset?: string }): { sessionId: string; agentPreset?: string } {
    const sessionId = payload.sessionId && payload.sessionId.length > 0 ? payload.sessionId : newId()
    if (this.records.some((r) => r.sessionId === sessionId)) {
      throw new RpcFailure('session-conflict', `session "${sessionId}" already exists`, { sessionId, requestedCwd: '', existingCwd: '' })
    }
    const now = Date.now()
    const workspaceId = payload.workspaceId ?? 'default'
    const record: SessionRecord = {
      sessionId,
      title: '',
      titleAuto: true,
      workspaceId,
      // 框架里会话的 cwd = 工作区目录；composer 的「已绑定」判定读它，
      // 缺了会一直停在未绑定态（模型选择器锁死）。
      cwd: payload.cwd ?? this.workspacePath?.(workspaceId) ?? '',
      agentPreset: payload.agentPreset,
      messages: [],
      events: [],
      seq: 0,
      updatedAt: now,
      createdAt: now,
      running: false,
      blank: true,
      promptVersion: SYSTEM_PROMPT_VERSION,
      state: 'idle',
    }
    this.records.push(record)
    this.dirty.add(record.sessionId)
    this.attach?.(record.workspaceId, sessionId)
    this.persist()
    // host 面：侧栏会话列表靠这一帧增量更新。带上 cwd，运行时才能把会话
    // 映射到工作区（否则新建会话在刷新前反复点会重复建空白会话）。
    eventBus.publishHost('host/session-added', {
      type: 'host/session-added',
      sessionId,
      blank: true,
      ...(record.cwd.length === 0 ? {} : { cwd: record.cwd }),
      ...(payload.agentPreset === undefined ? {} : { agentPreset: payload.agentPreset }),
    })
    return { sessionId, ...(payload.agentPreset === undefined ? {} : { agentPreset: payload.agentPreset }) }
  }

  history(
    sessionId: string,
    options?: { limit?: number; sinceSeq?: number },
  ): { events: Array<{ event: SessionEvent }>; hasMore: boolean } {
    const record = this.record(sessionId)
    const since = options?.sinceSeq
    let events = since === undefined ? record.events : record.events.filter((event) => event.seq > since)
    // 默认不截断：前端首次打开会话靠全量事件重建投影，截断会让旧消息
    // 凭空消失。只有显式传 limit 才窗口化（并正确报告 hasMore）。
    const limit = options?.limit === undefined ? undefined : Math.max(1, Math.min(5_000, options.limit))
    const hasMore = limit !== undefined && events.length > limit
    if (hasMore && limit !== undefined) {
      // 指定 sinceSeq 时给最早的 limit 条（增量拉取），否则给最近的。
      events = since === undefined ? events.slice(-limit) : events.slice(0, limit)
    }
    return { events: events.map((event) => ({ event })), hasMore }
  }

  rename(sessionId: string, title: string): { title: string; seq: number } {
    const record = this.record(sessionId)
    const trimmed = title.trim()
    if (trimmed.length === 0) throw new RpcFailure('title-invalid', 'title must be non-blank', { sessionId })
    record.title = trimmed
    record.titleAuto = false
    record.blank = false
    this.append(record, 'session/renamed', { title: trimmed })
    this.persist()
    return { title: trimmed, seq: record.seq }
  }

  fork(sessionId: string): { sessionId: string } {
    const source = this.record(sessionId)
    const sessionId2 = newId()
    const now = Date.now()
    const forked: SessionRecord = {
      ...structuredClone(source),
      sessionId: sessionId2,
      events: [],
      seq: 0,
      updatedAt: now,
      createdAt: now,
      running: false,
      title: source.title.length > 0 ? `${source.title} (副本)` : '',
      // 继承了有意义的标题就不要再自动生成；空白副本保留自动标题资格。
      titleAuto: source.title.length > 0 ? false : source.titleAuto,
      // 分享 token 不能跟着分叉走。
      share: undefined,
    }
    this.records.push(forked)
    this.dirty.add(forked.sessionId)
    // 副本要落到源会话的工作区，否则侧栏长期落在「未分组」（刷新也不修）。
    this.attach?.(forked.workspaceId, sessionId2)
    this.persist()
    eventBus.publishHost('host/session-added', {
      type: 'host/session-added',
      sessionId: sessionId2,
      blank: forked.blank,
      parentSessionId: sessionId,
      ...(forked.cwd.length === 0 ? {} : { cwd: forked.cwd }),
    })
    return { sessionId: sessionId2 }
  }

  selectModel(sessionId: string, provider: string, model: string, reasoningEffort?: string): { selected: { provider: string; model: string; reasoningEffort?: string } } {
    const record = this.record(sessionId)
    record.model = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    this.dirty.add(sessionId)
    this.persist()
    return { selected: record.model }
  }

  /** 设置会话状态（审批等待 / 错误 / 空闲）。 */
  setState(sessionId: string, state: NonNullable<SessionRecord['state']>): void {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return
    record.state = state
    this.dirty.add(sessionId)
  }

  /** 子智能体工具面裁剪；undefined 表示不限制。 */
  setToolAllowlist(sessionId: string, tools: string[] | undefined): void {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return
    record.toolAllowlist = tools === undefined ? undefined : [...new Set(tools)]
    this.dirty.add(sessionId)
  }

  /** 最近一个回合的输出 token（子智能体配额用）。 */
  tokenUsageOf(sessionId: string): number {
    return this.records.find((item) => item.sessionId === sessionId)?.turnTokens ?? 0
  }

  /** 改会话工作目录（子智能体 worktree 隔离用）。 */
  setCwd(sessionId: string, cwd: string): void {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return
    record.cwd = cwd
    this.dirty.add(sessionId)
    this.persist()
  }

  /**
   * 保存附件（P7-01 / P7-02）：base64 / data URL -> `<dataDir>/attachments/<session>/`。
   * 返回 attachmentId，`session.prompt` 的 content 里用 `{type:'image', attachmentId}` 引用。
   */
  attachment(
    sessionId: string,
    input: { name?: string; mimeType?: string; data?: string },
  ): { attachmentId: string; name: string; mimeType: string; size: number; path: string } {
    const record = this.record(sessionId)
    const raw = String(input.data ?? '')
    if (raw.length === 0) throw new RpcFailure('bad-request', 'data is required', { issues: ['data is required'] })
    const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1
    const base64 = comma >= 0 ? raw.slice(comma + 1) : raw
    const buffer = Buffer.from(base64, 'base64')
    if (buffer.length === 0) throw new RpcFailure('bad-request', 'attachment data is empty', { issues: ['empty'] })
    if (buffer.length > 20 * 1024 * 1024) {
      throw new RpcFailure('attachment-too-large', 'attachment exceeds 20MB', { bytes: buffer.length })
    }
    const mimeType = String(input.mimeType ?? 'application/octet-stream')
    const ext = mimeType.split('/')[1]?.split('+')[0]?.replace(/[^a-z0-9]/gi, '') ?? 'bin'
    const id = `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const dir = path.join(ensureDataDir(), 'attachments', sessionId)
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, `${id}.${ext}`)
    fs.writeFileSync(target, buffer)
    const attachment = {
      id,
      name: String(input.name ?? `attachment.${ext}`),
      mimeType,
      size: buffer.length,
      path: target,
    }
    record.attachments = [...(record.attachments ?? []), attachment]
    this.dirty.add(sessionId)
    this.persist()
    return { attachmentId: id, name: attachment.name, mimeType, size: buffer.length, path: target }
  }

  /** 读取附件元数据。 */
  attachmentOf(sessionId: string, attachmentId: string): { id: string; name: string; mimeType: string; size: number; path: string } | undefined {
    return this.records.find((item) => item.sessionId === sessionId)?.attachments?.find((item) => item.id === attachmentId)
  }

  /** 读会话状态；旧记录没有 state 时按 running 推导。 */
  stateOf(sessionId: string): 'idle' | 'running' | 'waiting-approval' | 'error' {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return 'idle'
    if (record.state !== undefined) return record.state
    return record.running ? 'running' : 'idle'
  }

  /**
   * 恢复上次回合：取 `llmMessages` 里最后一条用户消息重发。
   * 用于崩溃 / 取消后想接着跑，而不是让用户重新描述任务。
   */
  resume(sessionId: string): { accepted: true } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const lastUser = [...(record.llmMessages ?? [])].reverse().find((message) => message.role === 'user')
    if (lastUser === undefined) {
      throw new RpcFailure('session-no-history', 'session has no user message to resume', { sessionId })
    }
    void this.prompt(sessionId, {
      mode: 'queue',
      content: [{ type: 'text', text: lastUser.content }],
    }).catch((error: unknown) => {
      console.error(`[wexora-server] session "${sessionId}" resume 失败：`, error)
    })
    return { accepted: true }
  }

  /** 创建一个回合检查点（保留最近 10 个）。 */
  checkpoint(sessionId: string): { id: string; createdAt: number } {
    const record = this.record(sessionId)
    const checkpoint: SessionCheckpoint = {
      id: `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      turn: record.turn ?? 0,
      messagesLength: record.messages.length,
      seq: record.seq,
      llmMessages: structuredClone(record.llmMessages ?? []),
      ...(record.historySummary === undefined ? {} : { historySummary: record.historySummary }),
    }
    record.checkpoints = [...(record.checkpoints ?? []), checkpoint].slice(-10)
    this.dirty.add(sessionId)
    this.persist()
    return { id: checkpoint.id, createdAt: checkpoint.createdAt }
  }

  /** 回滚到某个检查点：截断消息 / 恢复 LLM 上下文，事件流保留审计。 */
  rollback(sessionId: string, checkpointId: string): { restored: true; turn: number } {
    const record = this.record(sessionId)
    const checkpoint = (record.checkpoints ?? []).find((item) => item.id === checkpointId)
    if (checkpoint === undefined) {
      throw new RpcFailure('checkpoint-not-found', `checkpoint "${checkpointId}" not found`, { sessionId, checkpointId })
    }
    record.messages = record.messages.slice(0, checkpoint.messagesLength)
    record.llmMessages = structuredClone(checkpoint.llmMessages)
    record.historySummary = checkpoint.historySummary
    record.turn = checkpoint.turn
    record.state = 'idle'
    this.append(record, 'session/rollback', {
      checkpointId,
      turn: checkpoint.turn,
      messagesLength: checkpoint.messagesLength,
    })
    this.dirty.add(sessionId)
    this.persist()
    return { restored: true, turn: checkpoint.turn }
  }

  cancel(sessionId: string): { accepted: true } {
    const controller = this.running.get(sessionId)
    if (controller !== undefined) controller.abort()
    this.running.delete(sessionId)
    // 撤销挂起的问答 / 审批：否则回合虽然被 abort，工具循环仍可能挂在
    // `waitForApproval` / `questionService.ask` 上直到超时。
    try {
      this.enhancements?.onCancel?.(sessionId)
    } catch (error) {
      console.error('[wexora-server] onCancel 回调失败：', error)
    }
    const record = this.records.find((r) => r.sessionId === sessionId)
    if (record !== undefined && record.running) {
      record.running = false
      this.dirty.add(sessionId)
      // 先登记再发帧：回合自身的收尾路径（可能立刻发生）据此跳过第二条
      // turn/end，避免前端收到重复的回合终止事件。
      this.closedTurns.set(sessionId, record.turn ?? 0)
      this.emit(record, 'turn/end', {
        turn: record.turn ?? 0,
        reason: { kind: 'aborted', reason: 'cancelled by user' },
      })
      this.persist()
      eventBus.publishHost('host/session-status', { type: 'host/session-status', sessionId, running: false })
    }
    return { accepted: true }
  }

  /** 回合收尾发 `turn/end`；若该 turn 已被 `cancel()` 收束过则跳过。 */
  private emitTurnEnd(record: SessionRecord, turn: number, reason: Record<string, unknown>): void {
    if (this.closedTurns.get(record.sessionId) === turn) return
    this.emit(record, 'turn/end', { turn, reason })
  }

  /**
   * 记录会话绑定的 Agent 预设。`agentPreset.select` 之前只校验不落地，
   * 会话层读到的仍是创建时的旧值 —— 选择等于没生效。
   */
  setAgentPreset(sessionId: string, agentPreset: string | undefined): { agentPreset?: string } {
    const record = this.record(sessionId)
    record.agentPreset = agentPreset
    this.dirty.add(sessionId)
    this.persist()
    return { ...(agentPreset === undefined ? {} : { agentPreset }) }
  }

  /** 导出会话（P8-03）：markdown / json。 */
  export(sessionId: string, format: 'markdown' | 'json' = 'markdown'): { text: string; filename: string } {
    const record = this.record(sessionId)
    const safeTitle = record.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || record.sessionId
    if (format === 'json') {
      return { text: JSON.stringify(record, null, 2), filename: `${safeTitle}.json` }
    }
    const lines = [`# ${record.title || record.sessionId}`, '']
    for (const message of record.messages) {
      const role = message.role === 'user' ? '用户' : message.role === 'assistant' ? '助手' : '工具'
      lines.push(`## ${role}`, '', message.content, '')
    }
    return { text: lines.join('\n'), filename: `${safeTitle}.md` }
  }

  /** 导入会话（P8-03）：接受单条或数组，生成新 id 避免冲突。 */
  importSessions(payload: { sessions?: unknown } | unknown): { imported: number } {
    const raw = Array.isArray(payload)
      ? payload
      : payload !== null && typeof payload === 'object' && Array.isArray((payload as { sessions?: unknown }).sessions)
        ? ((payload as { sessions: unknown[] }).sessions)
        : [payload]
    let imported = 0
    for (const item of raw) {
      if (item === null || typeof item !== 'object') continue
      const source = item as Partial<SessionRecord>
      if (typeof source.sessionId !== 'string' || typeof source.title !== 'string') continue
      const sessionId = newId()
      const now = Date.now()
      const record: SessionRecord = {
        sessionId,
        title: source.title,
        titleAuto: false,
        workspaceId: typeof source.workspaceId === 'string' ? source.workspaceId : 'default',
        cwd: typeof source.cwd === 'string' ? source.cwd : '',
        messages: Array.isArray(source.messages) ? source.messages : [],
        events: [],
        seq: 0,
        updatedAt: now,
        createdAt: now,
        running: false,
        blank: false,
        ...(Array.isArray(source.llmMessages) ? { llmMessages: source.llmMessages } : {}),
        ...(Array.isArray(source.attachments) ? { attachments: source.attachments } : {}),
        ...(typeof source.historySummary === 'string' ? { historySummary: source.historySummary } : {}),
      }
      this.records.push(record)
      this.dirty.add(sessionId)
      imported += 1
    }
    if (imported > 0) this.persist()
    return { imported }
  }

  /** 创建分享（P8-04）：只读 token，可设过期小时数。 */
  share(sessionId: string, ttlHours?: number): { token: string; url: string; expiresAt?: number } {
    const record = this.record(sessionId)
    const token = `share-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
    const expiresAt = typeof ttlHours === 'number' && ttlHours > 0 ? Date.now() + ttlHours * 3600_000 : undefined
    record.share = { token, createdAt: Date.now(), ...(expiresAt === undefined ? {} : { expiresAt }) }
    this.dirty.add(sessionId)
    this.persist()
    return { token, url: `/api/share/${token}`, ...(expiresAt === undefined ? {} : { expiresAt }) }
  }

  unshare(sessionId: string): { shared: false } {
    const record = this.record(sessionId)
    record.share = undefined
    this.dirty.add(sessionId)
    this.persist()
    return { shared: false }
  }

  /** 按 token 读取分享内容（只读）。 */
  shared(token: string): { title: string; markdown: string; expiresAt?: number } | undefined {
    const record = this.records.find((item) => item.share?.token === token)
    if (record === undefined) return undefined
    if (record.share?.expiresAt !== undefined && record.share.expiresAt < Date.now()) return undefined
    return {
      title: record.title || record.sessionId,
      markdown: this.export(record.sessionId, 'markdown').text,
      ...(record.share?.expiresAt === undefined ? {} : { expiresAt: record.share.expiresAt }),
    }
  }

  /** 重新生成上一轮（P8-05）：截掉最后一条用户消息之后的上下文再跑。 */
  regenerate(sessionId: string): { accepted: true } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const messages = record.llmMessages ?? []
    let lastUser = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === 'user') {
        lastUser = index
        break
      }
    }
    if (lastUser < 0) throw new RpcFailure('session-no-history', 'session has no user message to regenerate', { sessionId })
    const text = messages[lastUser]?.content ?? ''
    record.llmMessages = messages.slice(0, lastUser)
    record.historySummary = undefined
    this.dirty.add(sessionId)
    this.persist()
    void this.prompt(sessionId, {
      mode: 'queue',
      content: [{ type: 'text', text }],
    }).catch((error: unknown) => {
      console.error(`[wexora-server] session "${sessionId}" regenerate 失败：`, error)
    })
    return { accepted: true }
  }

  /** 从指定事件 seq 分叉（P8-06）：事件截断，消息/上下文保留到该点。 */
  forkAt(sessionId: string, seq: number): { sessionId: string } {
    const source = this.record(sessionId)
    const sessionId2 = newId()
    const now = Date.now()
    const events = source.events.filter((event) => event.seq <= seq)
    const forked: SessionRecord = {
      ...structuredClone(source),
      sessionId: sessionId2,
      events,
      seq: events.at(-1)?.seq ?? 0,
      updatedAt: now,
      createdAt: now,
      running: false,
      state: 'idle',
      title: source.title.length > 0 ? `${source.title} (分支)` : '',
      titleAuto: false,
      share: undefined,
    }
    this.records.push(forked)
    this.dirty.add(sessionId2)
    this.attach?.(forked.workspaceId, sessionId2)
    this.persist()
    eventBus.publishHost('host/session-added', {
      type: 'host/session-added',
      sessionId: sessionId2,
      blank: forked.blank,
      parentSessionId: sessionId,
      ...(forked.cwd.length === 0 ? {} : { cwd: forked.cwd }),
    })
    return { sessionId: sessionId2 }
  }

  /** 会话 trace（P9-03）：按 seq 返回事件时间线。 */
  trace(sessionId: string, limit = 500): {
    sessionId: string
    title: string
    events: Array<{ seq: number; time: number; type: string; data: unknown }>
    truncated: boolean
  } {
    const record = this.record(sessionId)
    const events = record.events.slice(-Math.max(1, Math.min(5_000, limit)))
    return {
      sessionId,
      title: record.title,
      events: events.map((event) => ({ seq: event.seq, time: event.time, type: event.type, data: event.data })),
      truncated: record.events.length > events.length,
    }
  }

  /** 编辑最后一条用户消息并重发（P8-05）。 */
  editMessage(sessionId: string, content: string): { accepted: true } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const text = String(content ?? '').trim()
    if (text.length === 0) throw new RpcFailure('bad-request', 'content is required', { issues: ['content is required'] })
    const messages = record.llmMessages ?? []
    let lastUser = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === 'user') {
        lastUser = index
        break
      }
    }
    if (lastUser < 0) throw new RpcFailure('session-no-history', 'session has no user message to edit', { sessionId })
    record.llmMessages = messages.slice(0, lastUser)
    record.historySummary = undefined
    this.dirty.add(sessionId)
    this.persist()
    void this.prompt(sessionId, {
      mode: 'queue',
      content: [{ type: 'text', text }],
    }).catch((error: unknown) => {
      console.error(`[wexora-server] session "${sessionId}" editMessage 失败：`, error)
    })
    return { accepted: true }
  }

  /** 回滚到指定事件 seq（P8-06）：截断事件 / 消息，保留会话本身。 */
  rollbackToMessage(sessionId: string, seq: number): { restored: true; seq: number } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const kept = record.events.filter((event) => event.seq <= seq)
    const surfaceCount = kept.filter((event) => event.surfaceOp === 'append').length
    record.events = kept
    record.seq = kept.at(-1)?.seq ?? 0
    record.messages = record.messages.slice(0, surfaceCount)
    record.llmMessages = undefined
    record.historySummary = undefined
    record.running = false
    record.state = 'idle'
    this.dirty.add(sessionId)
    this.persist()
    return { restored: true, seq: record.seq }
  }

  /** 会话管理元数据（P8-02）。 */
  meta(sessionId: string): { pinned: boolean; starred: boolean; tags: string[] } {
    const record = this.record(sessionId)
    return { pinned: record.pinned === true, starred: record.starred === true, tags: [...(record.tags ?? [])] }
  }

  pin(sessionId: string, pinned: boolean): { pinned: boolean } {
    const record = this.record(sessionId)
    record.pinned = pinned
    this.dirty.add(sessionId)
    this.persist()
    return { pinned }
  }

  star(sessionId: string, starred: boolean): { starred: boolean } {
    const record = this.record(sessionId)
    record.starred = starred
    this.dirty.add(sessionId)
    this.persist()
    return { starred }
  }

  tag(sessionId: string, tags: string[]): { tags: string[] } {
    const record = this.record(sessionId)
    record.tags = [...new Set(tags.map((tag) => String(tag).trim()).filter((tag) => tag.length > 0))].slice(0, 20)
    this.dirty.add(sessionId)
    this.persist()
    return { tags: [...record.tags] }
  }

  /** 本轮用哪个模型：prompt 显式指定 > 会话已选 > 设置默认。 */
  private resolveSelection(record: SessionRecord, payload: { provider?: string; model?: string; reasoningEffort?: string }): { provider: string; model: string; reasoningEffort?: string } | undefined {
    if (payload.provider !== undefined && payload.model !== undefined) {
      return { provider: payload.provider, model: payload.model, ...(payload.reasoningEffort === undefined ? {} : { reasoningEffort: payload.reasoningEffort }) }
    }
    if (record.model !== undefined) {
      return { provider: record.model.provider, model: record.model.model, ...(record.model.reasoningEffort === undefined ? {} : { reasoningEffort: record.model.reasoningEffort }) }
    }
    return this.fallbackSelection()
  }

  /**
   * 外部来源（子智能体等）向本会话追加一条事件。
   *
   * 走与内部同一条 seq / 持久化路径，这样它会出现在 `session.history` 里、
   * 父会话的消息流才能渲染出来。**不广播**：调用方自己发 mux 帧，避免同一
   * 条事件推两遍。
   */
  appendExternal(sessionId: string, type: string, data: unknown): SessionEvent {
    const record = this.record(sessionId)
    const event = this.append(record, type, data)
    this.persist()
    return event
  }

  /** 当前会话的模型选择（session.models 用）。 */
  currentSelection(sessionId: string): { provider: string; model: string; reasoningEffort?: string } | undefined {
    const record = this.records.find((r) => r.sessionId === sessionId)
    if (record?.model !== undefined) return record.model
    return this.fallbackSelection()
  }

  /** 设置里的默认模型；读不到或没有已登记供应商时返回 undefined。 */
  private fallbackSelection(): { provider: string; model: string; reasoningEffort?: string } | undefined {
    try {
      const value = this.defaultSelection?.()
      if (value !== undefined && value.provider.length > 0 && value.model.length > 0) return value
    } catch {
      /* 设置不可用时不做任何回退，交由上层提示先选择模型 */
    }
    return undefined
  }

  /** 会话绑定的 Agent 预设 id。 */
  agentPresetOf(sessionId: string): string | undefined {
    return this.records.find((r) => r.sessionId === sessionId)?.agentPreset
  }

  /**
   * 发起一轮对话：把用户消息落库 -> 流式调 LLM -> 工具循环 -> 事件流。
   *
   * payload 与框架的 `session.prompt` wire 形状一致：
   *   `{ sessionId, mode: 'queue' | 'steer', content: [{type:'text',text}], clientTimeZone? }`
   * 同一会话串行执行，后到的请求等前一个结束；`steer` 会先打断在途的那一轮。
   */
  async prompt(
    sessionId: string,
    payload: {
      mode?: string
      content?: Array<{ type: string; text?: string; attachmentId?: string }>
      clientTimeZone?: string
      provider?: string
      model?: string
      reasoningEffort?: string
      signal?: AbortSignal
    },
  ): Promise<{ accepted: true }> {
    const record = this.record(sessionId)
    const parts = Array.isArray(payload.content) ? payload.content : []
    const content = parts
      .filter((part) => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => (part as { text: string }).text)
      .join('')
    // 多模态附件（P7-01）：image 部件按 attachmentId 读取 base64。
    const images: Array<{ data: string; mimeType: string }> = []
    for (const part of parts) {
      if (part === null || typeof part !== 'object' || part.type !== 'image' || typeof part.attachmentId !== 'string') continue
      const attachment = this.attachmentOf(sessionId, part.attachmentId)
      if (attachment === undefined) continue
      try {
        images.push({ data: fs.readFileSync(attachment.path).toString('base64'), mimeType: attachment.mimeType })
      } catch {
        /* 附件文件缺失：跳过 */
      }
    }
    // 粘贴图片（P7-03）：正文里的 `attachment://<id>` 也转成图片。
    let textContent = content
    for (const match of textContent.matchAll(/attachment:\/\/([A-Za-z0-9_-]+)/g)) {
      const attachment = this.attachmentOf(sessionId, match[1] as string)
      if (attachment === undefined) continue
      try {
        images.push({ data: fs.readFileSync(attachment.path).toString('base64'), mimeType: attachment.mimeType })
        textContent = textContent.replace(match[0], '')
      } catch {
        /* 附件文件缺失：保留标记 */
      }
    }
    if (content.trim().length === 0 && images.length === 0) {
      throw new RpcFailure('bad-request', 'content is required', { issues: ['content is required'] })
    }
    const mode = payload.mode === 'steer' ? 'steer' : 'queue'

    const run = async (): Promise<{ accepted: true }> => {
      // 新回合开始：清掉上一回合的「已被 cancel 收束」标记。
      this.closedTurns.delete(sessionId)
      if (mode === 'steer') {
        const inFlight = this.running.get(sessionId)
        if (inFlight !== undefined) inFlight.abort()
      }
      const controller = new AbortController()
      this.running.set(sessionId, controller)
      const onAbort = (): void => controller.abort()
      payload.signal?.addEventListener('abort', onAbort)
      record.running = true
      record.blank = false
      record.state = 'running'
      this.dirty.add(sessionId)
      eventBus.publishHost('host/session-status', { type: 'host/session-status', sessionId, running: true })

      const turn = (record.turn ?? 0) + 1
      try {
        if (record.title.length === 0) {
          record.title = content.slice(0, 40)
          record.titleAuto = true
        }
        record.turn = turn
        record.turnTokens = 0
        this.dirty.add(sessionId)
        // 回合检查点：保存用户输入前的消息 / 上下文，供回滚用。
        this.checkpoint(sessionId)
        this.emit(record, 'turn/start', { turn, promptVersion: SYSTEM_PROMPT_VERSION })
        // 新一轮开始：清掉上一轮的会话级投影（todos 等）。放在 turn/start 之后，
        // 让客户端先收到 turn/start 再收到清空帧。
        try {
          this.enhancements?.onTurnStart?.(sessionId)
        } catch (error) {
          console.error('[wexora-server] onTurnStart 回调失败：', error)
        }

        const selection = this.resolveSelection(record, payload)
        if (selection === undefined) {
          throw new Error('尚未选择模型：请先在设置里登记并选择一个供应商')
        }
        const allTools = this.enhancements?.toolList(content, record.cwd) ?? []
        // 子智能体工具面裁剪：只保留 allowlist 内的工具。
        const tools =
          record.toolAllowlist === undefined
            ? allTools
            : allTools.filter((tool) => record.toolAllowlist!.includes(tool.name))
        // 模型路由：按本轮输入 / 工具面选择实际模型；未配置时沿用会话选择。
        const routed =
          this.enhancements?.routeSelection?.({
            content,
            tools: tools.map((tool) => tool.name),
            primary: selection,
          }) ?? selection
        const systemParts: string[] = []
        const preset = this.enhancements?.agentPreset(sessionId)
        if (preset !== undefined && preset.length > 0) systemParts.push(preset)
        const skillPrompt = this.enhancements?.skillsPrompt(content, record.cwd) ?? ''
        if (skillPrompt.length > 0) systemParts.push(skillPrompt)
        // 长期记忆：与技能同级的系统提示片段（A4 的 memory 服务经此注入）。
        const memoryPrompt = this.enhancements?.memoryPrompt?.(sessionId, content, record.workspaceId) ?? ''
        if (memoryPrompt.length > 0) systemParts.push(memoryPrompt)
        // 动态环境：工作目录 / 当前时间 / 工具清单。让模型知道自己在哪、能用
        // 哪些工具，避免发明不存在的工具名（`pws` / `tool.run` 之类）。
        const envPrompt = environmentPrompt(record.cwd, tools)
        if (envPrompt.length > 0) systemParts.push(envPrompt)
        const system = systemParts.join('\n\n')
        const userMessage = createUserMessage([textBlock(content)], { kind: 'user' })
        record.messages.push({ role: 'user', content: textContent, time: Date.now() })
        // 跨回合上下文：`session.prompt` 的 wire 只带本轮内容，历史必须由宿主
        // 补。上一轮成功结束时存下的 LlmMessage[] 是带 tool_calls / tool_call_id
        // 的完整形状；超出预算的旧消息交给 LLM 压缩成摘要，再拼本轮输入。
        const prepared = prepareHistory(record.llmMessages)
        let historySummary = record.historySummary ?? ''
        if (prepared.dropped.length > 0 && this.enhancements?.summarize !== undefined) {
          try {
            const next = (await this.enhancements.summarize(sessionId, prepared.dropped)).trim()
            if (next.length > 0) historySummary = next.slice(0, 2_000)
          } catch (error) {
            console.warn('[wexora-server] 上下文摘要失败，保留旧摘要：', error)
          }
        }
        record.historySummary = historySummary
        const llmMessages: LlmMessage[] = [
          ...(historySummary.length > 0
            ? [{ role: 'system', content: `# 历史摘要\n${historySummary}` }]
            : []),
          ...prepared.kept,
          { role: 'user', content: textContent, ...(images.length > 0 ? { images } : {}) },
        ]

        let maxTokens = false
        let turnTokens = 0
        let hadTools = false
        const turnStartedAt = Date.now()
        let turnFailure: { kind: 'error'; code?: string; message?: string } | { kind: 'aborted' } | undefined
        // agent 工具循环：最多 8 步，直到 LLM 不再请求工具。
        for (let index = 0; index < 8; index += 1) {
          const step = index + 1
          this.emit(record, 'step/start', { turn, step })
          if (step === 1) this.emit(record, 'user/message', userMessage, { surfaceOp: 'append' })

          const chunkSeqs: number[] = []
          const byIndex = new Map<number, AssistantBlock>()

          // 流式工具执行：tool-call 块一结束就开始跑，不等整条 assistant
          // 消息生成完。结果先缓存，等 assistant/message 发出后按调用顺序
          // 回灌，保证 llmMessages 的 tool_call_id 顺序与 tool_calls 一致。
          const early = new Map<string, Promise<ToolExecResult>>()
          let writeChain: Promise<unknown> = Promise.resolve()
          const executeTool = async (call: ToolCall, callEvent: SessionEvent): Promise<ToolExecResult> => {
            if (controller.signal.aborted) {
              return { call, callEvent, toolContent: '工具已取消', isError: true }
            }
            // 熔断：冷却期内直接拒绝，避免模型反复撞同一堵墙。
            if (isCircuitOpen(call.name)) {
              return {
                call,
                callEvent,
                toolContent: `工具「${call.name}」连续失败，已触发熔断；请稍后再试或换一种方式。`,
                isError: true,
              }
            }
            let toolContent = ''
            let isError = false
            let lastCode: string | undefined
            const decision = retryDecision(call.name, undefined)
            for (let attempt = 0; attempt < decision.maxAttempts; attempt += 1) {
              if (controller.signal.aborted) {
                return { call, callEvent, toolContent: '工具已取消', isError: true }
              }
              const startedAt = Date.now()
              try {
                const result = await runWithToolSignal(controller.signal, () =>
                  this.enhancements!.tools.run(sessionId, call.name, parseArguments(call.arguments)),
                )
                if (result.isError === true) {
                  isError = true
                  toolContent = result.content ?? safeStringify(result.output) ?? '工具执行失败'
                  lastCode = result.error?.code
                } else {
                  toolContent = result.content ?? safeStringify(result.output)
                  isError = false
                  lastCode = undefined
                }
              } catch (error) {
                isError = true
                toolContent = error instanceof Error ? error.message : String(error)
                lastCode = 'TOOL_FAILED'
              }
              recordToolCall(call.name, Date.now() - startedAt, isError, lastCode)
              if (!isError) break
              // 只对幂等读工具的瞬态错误重试；写 / 执行类不自动重试。
              const retry = retryDecision(call.name, lastCode)
              if (!retry.retry || attempt >= retry.maxAttempts - 1) break
              try {
                await retryDelay(retry.backoffMs * 2 ** attempt, controller.signal)
              } catch {
                return { call, callEvent, toolContent: '工具已取消', isError: true }
              }
            }
            recordToolOutcome(call.name, isError)
            toolContent = redactSecrets(
              isError
                ? `${toolContent}\n（工具执行失败；请检查参数或换一种方式，不要重复同样的调用。）`
                : toolContent,
            )
            return { call, callEvent, toolContent, isError }
          }
          const startTool = (call: ToolCall): Promise<ToolExecResult> => {
            const existing = early.get(call.id)
            if (existing !== undefined) return existing
            if (turnFailure !== undefined || controller.signal.aborted) {
              return Promise.resolve({
                call,
                callEvent: { seq: 0 } as SessionEvent,
                toolContent: '工具已取消',
                isError: true,
              })
            }
            const callEvent = this.emit(record, 'tool/call', {
              turn,
              step,
              callId: call.id,
              name: call.name,
              arguments: redactValue(call.arguments),
            })
            const category = permissionOf(call.name)?.category
            let promise: Promise<ToolExecResult>
            if (category === 'write' || category === 'exec') {
              promise = writeChain.then(() => executeTool(call, callEvent))
              writeChain = promise.then(
                () => undefined,
                () => undefined,
              )
            } else {
              promise = executeTool(call, callEvent)
            }
            early.set(call.id, promise)
            return promise
          }

          if (this.executor === undefined) {
            const text = '（后端未装配 LLM 执行器，无法生成回复）'
            const event = this.emit(record, 'assistant/chunk', {
              turn,
              step,
              chunk: { type: 'text-delta', index: 0, text },
            })
            chunkSeqs.push(event.seq)
            byIndex.set(0, textBlock(text))
          } else {
            for await (const chunk of this.executor.chatStream({
              provider: routed.provider,
              model: routed.model,
              // 每步都带完整上下文（含上一轮的 tool-call / tool 结果），
              // 否则模型看不到工具返回，无法决定下一步。
              messages: [...(system.length > 0 ? [{ role: 'system', content: system }] : []), ...llmMessages],
              signal: controller.signal,
              ...(tools.length > 0 ? { tools } : {}),
              ...(routed.reasoningEffort === undefined ? {} : { reasoningEffort: routed.reasoningEffort }),
              jsonMode: isJsonMode(sessionId),
            })) {
              if (chunk.type === 'usage') {
                const usage = chunk.usage as Record<string, unknown>
                const output =
                  usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.completionTokens
                if (typeof output === 'number' && Number.isFinite(output)) {
                  turnTokens += output
                  record.turnTokens = (record.turnTokens ?? 0) + output
                }
                // 附带成本估算（未收录模型为 0）；UI / 审计可读 usage.cost。
                const cost = estimateCost(routed.provider, routed.model, usage)
                chunk.usage = { ...usage, cost }
                recordUsage({ sessionId, provider: routed.provider, model: routed.model, usage })
              }
              if (chunk.type === 'finish') {
                if (chunk.reason.kind === 'max-tokens') maxTokens = true
                else if (chunk.reason.kind === 'aborted') {
                  turnFailure = { kind: 'aborted' }
                } else if (chunk.reason.kind === 'error') {
                  // 执行器把「调用方中止」也归一成 error(code='aborted')；
                  // 会话侧按中止处理，别报成模型失败。
                  if (chunk.reason.code === 'aborted') {
                    turnFailure = { kind: 'aborted' }
                  } else {
                    turnFailure = {
                      kind: 'error',
                      ...(chunk.reason.code === undefined ? {} : { code: chunk.reason.code }),
                      ...(chunk.reason.message === undefined ? {} : { message: chunk.reason.message }),
                    }
                  }
                }
              }
              const event = this.emit(record, 'assistant/chunk', { turn, step, chunk })
              chunkSeqs.push(event.seq)
              applyChunk(byIndex, chunk)
              // 流式执行：tool-call 块结束即启动，不等整条 assistant 消息。
              if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
                startTool(chunk.block)
              }
            }
          }

          // 块按 index 排序，既去重又保持流内顺序。
          const blocks = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block)

          // 上游报错 / 中止：不再执行任何工具（参数可能只到一半），把已收到的
          // 块落成一条 assistant/message 供转录，然后直接收束回合。
          if (turnFailure !== undefined) {
            const failureMessage = createAssistantMessage(
              blocks.map((block) =>
                block.type === 'tool-call'
                  ? { ...block, arguments: redactSecrets(block.arguments) }
                  : block,
              ),
              { provider: routed.provider, model: routed.model },
            )
            record.messages.push({ role: 'assistant', content: blocks.map(blockText).join(''), time: Date.now() })
            this.emit(record, 'assistant/message', { turn, step, message: failureMessage }, { surfaceOp: 'append', sourceEventSeqs: chunkSeqs })
            this.emit(record, 'step/end', { turn, step })
            break
          }

          const message = createAssistantMessage(
            // 工具调用的入参在转录 / 事件 / 历史里都脱敏；执行仍用 blocks 原始值。
            blocks.map((block) =>
              block.type === 'tool-call'
                ? { ...block, arguments: redactSecrets(block.arguments) }
                : block,
            ),
            { provider: selection.provider, model: selection.model },
          )
          const assistantText = blocks.map(blockText).join('')
          // 转录里保留 reasoning（供前端展示思考），但回写给 LLM 的上下文只带
          // 正文：思考内容是模型内部产物，回灌既浪费 token 又容易泄露/干扰。
          const contextText = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('')
          record.messages.push({ role: 'assistant', content: assistantText, time: Date.now() })
          this.emit(record, 'assistant/message', { turn, step, message }, { surfaceOp: 'append', sourceEventSeqs: chunkSeqs })
          const toolCalls = blocks.filter((block): block is Extract<AssistantBlock, { type: 'tool-call' }> => block.type === 'tool-call')
          if (toolCalls.length > 0) {
            // assistant 轮：把 tool_calls 一并进上下文（OpenAI 协议形状）。
            llmMessages.push({
              role: 'assistant',
              content: contextText,
              tool_calls: toolCalls.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: redactSecrets(call.arguments) },
              })),
            })
          } else {
            llmMessages.push({ role: 'assistant', content: contextText })
          }
          // 流式执行已经启动的 tool-call 直接复用；没启动的（例如流里没收到
          // block-end）在这里补启动。读 / 网络 / meta 最多 4 个并行，
          // write / exec 由 startTool 内部串行。
          const toolResults = await mapLimit(toolCalls, MAX_PARALLEL_TOOLS, startTool)
          if (toolCalls.length > 0) hadTools = true
          for (const result of toolResults) {
            const resultMessage = createToolResultMessage(result.call.id, [textBlock(result.toolContent)], result.isError)
            record.messages.push({ role: 'tool', content: result.toolContent, time: Date.now() })
            // tool 结果进上下文（下一步的模型要看到它）；超长结果裁剪后回灌，
            // UI / 事件仍保留完整内容。
            llmMessages.push({
              role: 'tool',
              tool_call_id: result.call.id,
              content: trimToolResult(result.toolContent),
            })
            this.emit(record, 'tool/result', {
              turn,
              step,
              message: resultMessage,
              ...(result.isError ? { error: { name: 'ToolError', code: 'TOOL_FAILED' } } : {}),
            }, { surfaceOp: 'append', sourceEventSeqs: [result.callEvent.seq] })
          }
          this.persist()

          if (controller.signal.aborted) {
            // 工具在中途遇取消：直接收束，没必要再发一次必然中止的请求。
            turnFailure = { kind: 'aborted' }
            this.emit(record, 'step/end', { turn, step })
            break
          }

          this.emit(record, 'step/end', { turn, step })
          if (turnTokens > MAX_TURN_TOKENS) {
            // 输出预算耗尽：不再继续工具循环，回合以 max-tokens 收束。
            maxTokens = true
            break
          }
          if (toolCalls.length === 0) break
          this.persist()
        }

        // 失败 / 中止的回合不写 llmMessages：半截的 tool_calls 没有对应 tool
        // 结果，留到下一轮会让上游直接报协议错误。落库也顺手裁剪，避免
        // sessions.json 随回合数无限膨胀。
        if (turnFailure === undefined) {
          // 摘要单独存 `historySummary`，不混进 llmMessages，避免下一轮被
          // 当成普通 system 消息再次裁剪。
          const first = llmMessages[0]
          const stored =
            historySummary.length > 0 &&
            first?.role === 'system' &&
            first.content.startsWith('# 历史摘要')
              ? llmMessages.slice(1)
              : llmMessages
          record.llmMessages = prepareHistory(stored).kept
        }
        // 首轮回复完成后异步生成中文标题（不阻塞回合：prompt 本身已立即受理）。
        if (turn === 1 && turnFailure === undefined && record.titleAuto !== false) {
          void this.generateTitle(record, content, routed)
        }
        this.emitTurnEnd(
          record,
          turn,
          turnFailure?.kind === 'error'
            ? {
                kind: 'error',
                error: {
                  message: turnFailure.message ?? 'model request failed',
                  code: turnFailure.code ?? 'MODEL_FAILED',
                },
              }
            : turnFailure?.kind === 'aborted' || controller.signal.aborted
              ? { kind: 'aborted', reason: 'cancelled by user' }
              : maxTokens
                ? { kind: 'max-tokens' }
                : { kind: 'completed' },
        )
        // 立刻翻 running：cancel 与本回合收尾竞态时，避免再补一条 turn/end。
        record.running = false
        record.state = turnFailure?.kind === 'error' ? 'error' : 'idle'
        recordTurn({
          sessionId,
          provider: routed.provider,
          model: routed.model,
          durationMs: Date.now() - turnStartedAt,
          tokens: turnTokens,
          error: turnFailure?.kind === 'error',
        })
        this.persist()
        // 目标循环：回合成功结束后，若目标仍 active 且未到轮次上限，
        // 自动发起下一轮。用 setImmediate 让当前锁先释放，避免自锁。
        if (turnFailure === undefined) {
          const nextPrompt = this.enhancements?.goalLoop?.(sessionId)
          if (nextPrompt !== undefined) {
            setImmediate(() => {
              void this.prompt(sessionId, {
                mode: 'queue',
                content: [{ type: 'text', text: nextPrompt }],
              }).catch((error: unknown) => {
                console.error(`[wexora-server] 目标循环下一轮失败：`, error)
              })
            })
          }
        }
        // 完成后自评：有工具调用的回合异步反思，结果落 session/reflection。
        if (turnFailure === undefined && hadTools && this.enhancements?.reflect !== undefined) {
          void this.reflect(record, routed)
        }
        // 自动记忆抽取：只挑带「记住 / 以后 / 偏好 / 决定」等信号的短句。
        if (turnFailure === undefined && this.enhancements?.memoryExtract !== undefined) {
          try {
            this.enhancements.memoryExtract(
              sessionId,
              record.messages.slice(-10).map((message) => ({ role: message.role, content: message.content })),
            )
          } catch (error) {
            console.warn('[wexora-server] 自动记忆抽取失败：', error)
          }
        }
        return { accepted: true }
      } catch (error) {
        const aborted = controller.signal.aborted
        const message = error instanceof Error ? error.message : String(error)
        this.emitTurnEnd(
          record,
          turn,
          aborted
            ? { kind: 'aborted', reason: message }
            : { kind: 'error', error: { message, code: 'MODEL_FAILED' } },
        )
        record.running = false
        record.state = aborted ? 'idle' : 'error'
        recordError(aborted ? 'turn-aborted' : 'turn-exception')
        this.persist()
        // 失败已经落在 turn/end 事件里（前端渲染成 turn-error 节点）；
        // prompt 本身仍回 accepted，避免把 RPC 调用变成第二个错误出口。
        return { accepted: true }
      } finally {
        payload.signal?.removeEventListener('abort', onAbort)
        // 「允许一次」只在本回合有效：回合收尾即撤销，否则跨回合全局放行。
        clearSessionApprovals(sessionId)
        this.running.delete(sessionId)
        record.running = false
        this.dirty.add(sessionId)
        // 这一轮结束后把会话顶到工作区最前（框架侧栏按最近活跃倒序）。
        this.attach?.(record.workspaceId, sessionId)
        this.persist()
        eventBus.publishHost('host/session-status', { type: 'host/session-status', sessionId, running: false })
      }
    }

    // 串行化：挂在前一次之后。
    const previous = this.locks.get(sessionId) ?? Promise.resolve()
    const next = previous.then(run, run)
    this.locks.set(sessionId, next.catch(() => undefined))
    // 立即受理：回合在后台跑，进度经 mux 流（assistant/chunk …）下行。
    // 客户端 callUnary 有 30s 默认超时，阻塞式等回合结束会把长回合拖成传输失败。
    next.catch((error: unknown) => {
      console.error(`[wexora-server] session "${sessionId}" 回合失败：`, error)
    })
    return { accepted: true }
  }

  /** 完成后自评：把最近的消息交给 LLM 检查任务是否真正完成。 */
  private async reflect(
    record: SessionRecord,
    selection: { provider: string; model: string },
  ): Promise<void> {
    const sessionId = record.sessionId
    try {
      const transcript = record.messages
        .slice(-20)
        .map((message) => `${message.role}: ${message.content}`)
        .join('\n')
        .slice(0, 12_000)
      const text = (await this.enhancements?.reflect?.(sessionId, transcript))?.trim()
      if (text === undefined || text.length === 0) return
      this.append(record, 'session/reflection', { text: text.slice(0, 2_000) })
      this.persist()
    } catch (error) {
      console.warn('[wexora-server] 完成后自评失败：', error)
    }
  }

  /**
   * 首轮回复后异步生成会话标题（`dsh-session-title-llm` 对齐）。
   *
   * 语义：
   *   - 只在标题仍是自动回退（`titleAuto !== false`）时进行；
   *   - 生成成功则写回 `SessionRecord.title`，追加一条 `session/title` 事件，
   *     并推 `session/projection`（key=`title`）让列表行 / 会话头立即刷新；
   *   - 失败静默保留首句回退；同一会话只发起一次。
   */
  private async generateTitle(
    record: SessionRecord,
    text: string,
    selection: { provider: string; model: string },
  ): Promise<void> {
    const sessionId = record.sessionId
    if (this.generatingTitles.has(sessionId)) return
    this.generatingTitles.add(sessionId)
    try {
      const generated = await this.titleGenerator?.({
        sessionId,
        text,
        provider: selection.provider,
        model: selection.model,
      })
      const current = this.records.find((item) => item.sessionId === sessionId)
      // 生成期间用户可能已经显式重命名：以最新的 titleAuto 为准，别覆盖。
      if (current === undefined || current.titleAuto === false) return
      const title = (generated ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)
      if (title.length === 0) {
        current.titleAuto = false
        return
      }
      current.title = title
      current.titleAuto = false
      const event = this.append(current, 'session/title', {
        title,
        source: { kind: 'llm' },
      })
      this.persist()
      // 事件帧（历史/审计）+ 投影帧（列表行与会话头即时刷新）。
      eventBus.publishMux('session/event', { type: 'session/event', sessionId, event })
      eventBus.publishMux('session/projection', {
        type: 'session/projection',
        sessionId,
        key: 'title',
        value: title,
        seq: event.seq,
      })
    } catch (error) {
      // 失败静默：保留首句回退，不打断会话。
      console.error(`[wexora-server] 会话 "${sessionId}" 标题生成失败：`, error)
      const current = this.records.find((item) => item.sessionId === sessionId)
      if (current !== undefined) current.titleAuto = false
    } finally {
      this.generatingTitles.delete(sessionId)
    }
  }
}

// ------------------------------------------------------------------ 工具函数

/**
 * 单会话事件硬上限：长对话里 assistant/chunk 每字一帧，无上限会让
 * sessions.json 指数膨胀、persist 全量重写变成 O(n²)。超限时丢弃最老的
 * ignorable 帧（chunk 等可由投影/转录恢复的细节），保留人类可见事件。
 */
/**
 * 动态环境片段：工作目录 + 当前时间 + 工具清单。
 *
 * 让模型知道自己在哪、有什么工具可用 —— 避免它发明不存在的工具名
 * （`pws` / `tool.run` 之类），也避免它把相对路径解析错地方。
 */
function environmentPrompt(cwd: string, tools: Array<{ name: string; description: string }>): string {
  const lines: string[] = ['# 运行环境', `- 系统提示版本：${SYSTEM_PROMPT_VERSION}`]
  if (cwd.length > 0) lines.push(`- 工作目录：${cwd}`)
  const now = new Date()
  lines.push(`- 当前时间：${now.toLocaleString('zh-CN', { hour12: false })}`)
  if (tools.length > 0) {
    lines.push(`- 可用工具（${tools.length} 个，只能用这些名字）：${tools.map((tool) => tool.name).join('、')}`)
  }
  return lines.join('\n')
}
const MAX_SESSION_EVENTS = 4000

/** 系统提示版本：回合事件 / 审计用；改系统提示时递增。 */
export const SYSTEM_PROMPT_VERSION = 'wexora-2026.12.21.1'

/** 同一步里最多并行执行多少个工具（读 / 网络 / meta）。 */
const MAX_PARALLEL_TOOLS = 4

/** 单回合输出 token 预算；超过后停止工具循环，避免无限烧钱。 */
const MAX_TURN_TOKENS = Number(process.env.WEXORA_MAX_TURN_TOKENS ?? 32_000)

/** 回灌模型上下文时，单条工具结果的字符上限（UI / 事件仍保留完整结果）。 */
const MAX_TOOL_RESULT_CHARS = 24_000

function trimToolResult(content: string): string {
  if (content.length <= MAX_TOOL_RESULT_CHARS) return content
  return `${content.slice(0, MAX_TOOL_RESULT_CHARS)}\n…（工具结果已截断，共 ${content.length} 字符）`
}

/** 有界并发 map：保持结果顺序，最多 limit 个同时跑。 */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await fn(items[index] as T, index)
    }
  })
  await Promise.all(workers)
  return results
}

/** 跨回合上下文最多保留的 LlmMessage 条数（约 40 轮）。 */
const MAX_HISTORY_MESSAGES = 80
/** 单条历史工具结果的字符上限（避免早期的大输出顶爆上下文）。 */
const MAX_HISTORY_TOOL_CHARS = 20_000
/**
 * 跨回合上下文的字符总预算（约 12 万字符 ≈ 60k~80k tokens，中文按 1.5~2 字符/token
 * 估算）。按预算从最新往回保留，避免长会话把每一轮的 prompt 顶到模型的上下文上限。
 */
const MAX_HISTORY_TOTAL_CHARS = 120_000

/**
 * 整理上一轮存下的 LLM 上下文：
 *   - 只留最后 MAX_HISTORY_MESSAGES 条；
 *   - 截断超长工具结果；
 *   - 窗口若从 tool 结果中间开始，丢掉开头的 tool 消息 —— 否则会留下
 *     「tool_call_id 找不到对应 assistant tool_calls」的非法上下文。
 */
function prepareHistory(previous: LlmMessage[] | undefined): {
  kept: LlmMessage[]
  dropped: LlmMessage[]
} {
  if (previous === undefined || previous.length === 0) return { kept: [], dropped: [] }
  const dropped: LlmMessage[] = []
  let recent = previous.slice(-MAX_HISTORY_MESSAGES)
  if (recent.length < previous.length) {
    dropped.push(...previous.slice(0, previous.length - recent.length))
  }
  const trimmed = recent.map((message) => {
    if (message.role === 'tool' && message.content.length > MAX_HISTORY_TOOL_CHARS) {
      return {
        ...message,
        content: `${message.content.slice(0, MAX_HISTORY_TOOL_CHARS)}\n…（历史工具结果已截断）`,
      }
    }
    return message
  })
  // 按字符预算从旧往新丢，直到总量落入预算；system / 最后一条用户消息保留。
  const size = (message: LlmMessage): number =>
    message.content.length + (message.tool_calls?.reduce((sum, call) => sum + call.function.arguments.length, 0) ?? 0)
  let total = trimmed.reduce((sum, message) => sum + size(message), 0)
  let start = 0
  while (total > MAX_HISTORY_TOTAL_CHARS && start < trimmed.length - 2) {
    const removed = trimmed[start] as LlmMessage
    total -= size(removed)
    dropped.push(removed)
    start += 1
  }
  recent = trimmed.slice(start)
  while (recent.length > 0 && recent[0]?.role === 'tool') {
    dropped.push(recent[0] as LlmMessage)
    recent = recent.slice(1)
  }
  return { kept: recent, dropped }
}

function seedLlmHistory(previous: LlmMessage[] | undefined): LlmMessage[] {
  return prepareHistory(previous).kept
}

/** 把一个 chunk 折叠进「index -> block」表（与框架 BlockAssembler 同语义）。 */
function applyChunk(byIndex: Map<number, AssistantBlock>, chunk: LlmChunk): void {
  switch (chunk.type) {
    case 'block-start':
      return
    case 'text-delta':
    case 'reasoning-delta': {
      const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning'
      const existing = byIndex.get(chunk.index)
      if (existing === undefined || existing.type !== kind) {
        byIndex.set(chunk.index, { type: kind, text: chunk.text })
      } else {
        existing.text += chunk.text
      }
      return
    }
    case 'tool-call-delta': {
      const existing = byIndex.get(chunk.index)
      if (existing === undefined || existing.type !== 'tool-call') {
        byIndex.set(chunk.index, {
          type: 'tool-call',
          id: chunk.id ?? '',
          name: chunk.name ?? '',
          arguments: chunk.argumentsDelta,
        })
      } else {
        if (chunk.id !== undefined) existing.id = chunk.id
        if (chunk.name !== undefined) existing.name = chunk.name
        existing.arguments += chunk.argumentsDelta
      }
      return
    }
    case 'block-end': {
      // block-end 是权威终态：直接替换该 index 上的累加结果。
      byIndex.set(chunk.index, chunk.block)
      return
    }
    case 'usage':
    case 'finish':
      return
  }
}

function blockText(block: AssistantBlock): string {
  return block.type === 'text' || block.type === 'reasoning' ? block.text : ''
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function newId(): string {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}
