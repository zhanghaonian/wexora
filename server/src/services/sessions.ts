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
import {
  buildContextUsage,
  estimateMessage,
  estimateMessages,
  estimateTokens,
  estimateTools,
  modelContextWindow,
  type ContextUsage,
} from './contextBudget.js'
import { BUILTIN_PROVIDERS } from '../llm/catalog.js'
import { SessionQueue, type QueueItem } from './sessionQueue.js'
import { buildPrompt, parsePromptFile, type ProjectChannel, type PromptFile } from './promptLayers.js'
import { shrinkForFirstTurn } from './promptBudget.js'
import type { TaskCenter } from './taskCenter.js'
import type { AgentPresetConfig } from './agentPresetSchema.js'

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
  /** 会话状态机：idle / running / waiting-approval / stopped / error。 */
  state?: 'idle' | 'running' | 'waiting-approval' | 'stopped' | 'error'
  /** 回合检查点（最近 10 个），用于回滚到某次用户输入之前。 */
  checkpoints?: SessionCheckpoint[]
  /** 子智能体工具面裁剪：非空时只允许这些工具。 */
  toolAllowlist?: string[]
  /** 最近一个回合累计的输出 token（子智能体配额用）。 */
  turnTokens?: number
  /** 会话累计输出 token（P1-21：子智能体跨轮配额用）。 */
  totalTokens?: number
  /** 会话累计成本（美元，P2-37：子智能体成本回传）。 */
  totalCost?: number
  /** P1-10：回合级输出 token 预算；0 / 未设置 = 不限。 */
  budgetTokens?: number
  /** P1-10：回合级成本预算（美元）；0 / 未设置 = 不限。 */
  budgetCost?: number
  /**
   * P1-2：会话树。`forkAt` 产生的分支记录父会话 id 与分叉点的事件序号；
   * 普通会话没有这两个字段。
   */
  parentSessionId?: string
  forkPointSeq?: number
  /** 附件（P7-01 / P7-02）。 */
  attachments?: Array<{ id: string; name: string; mimeType: string; size: number; path: string }>
  /** 会话管理（P8-02）。 */
  pinned?: boolean
  starred?: boolean
  tags?: string[]
  /** 分享（P8-04）。 */
  share?: { token: string; createdAt: number; expiresAt?: number }
  /** 属于哪个 bot；普通会话没有（P0 bot 内核）。 */
  botId?: string
  /** bot 会话种类：home / chat / thread / automation / worker / room。 */
  botChatKind?: 'home' | 'chat' | 'thread' | 'automation' | 'worker' | 'room'
  /** 该会话正在处理的 item（worker / automation 用）。 */
  botItemId?: string
  /** 最近一次请求的上下文用量（P1-1）。 */
  contextUsage?: ContextUsage
  /**
   * 被用户「移出上下文」的轮次（P1-3）。只影响发给模型的历史，
   * 聊天记录 / 事件流原样保留；下一次提问前可撤销。
   */
  contextExcludedTurns?: number[]
  /** 上一次「移出上下文」操作的快照，供撤销（P1-3）。 */
  contextExcludedUndo?: { turns: number[]; at: number }
  /** 最近一次压缩的结果（P1-2）。 */
  lastCompact?: { at: number; before: number; after: number; summaryChars: number }
  /** 回合结束但计划未完成（P1-6）。 */
  stopped?: { turn: number; openSteps: number; done: number; total: number; focusStep?: string }
  /** 会话备注（P1-7）：走 user 通道，不提升权限。 */
  sessionNote?: string
  /** P1-8：允许写入的目录（子智能体能力交集）。 */
  writeScope?: string[]
  /** P2-9：最近一回合的分段耗时（ms）。 */
  turnTiming?: { modelMs: number; toolMs: number; totalMs: number; steps: number }
  /** P2-2：绑定的提示词包 id（已发布版本）。 */
  promptPackId?: string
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
  /** P3-44：会话状态（标签页状态点用）。 */
  state?: 'idle' | 'running' | 'waiting-approval' | 'stopped' | 'error'
  parentSessionId?: string
  cwd?: string
  agentPreset?: string
  /** bot 会话标记（P0）；普通会话没有。 */
  botId?: string
  botChatKind?: 'home' | 'chat' | 'thread' | 'automation' | 'worker' | 'room'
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
  /** 可选：工具返回的图片（view_image），作为独立 user 消息回灌给视觉模型。 */
  image?: { data: string; mimeType: string }
}

/** 助手内容块（与框架 content block 同形；tool-call 的 arguments 是原始 JSON 字符串）。 */
export type AssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; signature?: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

/** LLM 流式 chunk（与框架 BlockAssembler 的输入同形）。 */
export type LlmChunk =
  | { type: 'block-start'; index: number; blockType: AssistantBlock['type'] }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: AssistantBlock }
  | { type: 'usage'; usage: Record<string, unknown> }
  /** P1-11：实际服务的模型（回退链切换时带来源与原因）。 */
  | {
      type: 'model'
      provider: string
      model: string
      fallbackFrom?: string
      reason?: string
    }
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
  /**
   * 产生这条消息的回合号（P1-3 上下文清理用）。内部字段，不发给模型；
   * 执行器只读 role / content / tool_calls / tool_call_id / images。
   */
  turn?: number
}

export interface SessionLlmRequest {
  provider: string
  model: string
  messages: LlmMessage[]
  signal?: AbortSignal
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  reasoningEffort?: string
  /** P1-4：推理预算（token）；0 / 未设置表示不启用扩展思考。 */
  thinkingBudget?: number
  /** P1-5：缓存键（Responses 协议的 prompt_cache_key）。 */
  cacheKey?: string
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
  skillsPrompt: (text: string, workspacePath?: string, sessionId?: string) => string
  /** 按本轮输入生成长期记忆片段（返回空串表示没有相关记忆）。 */
  memoryPrompt?: (sessionId: string, text: string, workspaceId?: string) => string
  /** bot 身份 / 记忆注入（P0）：返回空串表示该会话不是 bot 会话。 */
  botPrompt?: (sessionId: string) => string
  /** 回合成功结束后调用（first-run / 记忆写保护用）。 */
  onTurnEnd?: (sessionId: string) => void
  /** 取会话绑定的 Agent 预设正文。 */
  agentPreset: (sessionId: string) => string | undefined
  /** P1-1：取会话绑定的预设组装配置（工具面 / 预算 / 权限）。 */
  agentPresetConfig?: (sessionId: string) => AgentPresetConfig | undefined
  /** 工具执行器（agent 工具循环用）。失败以 `isError` 返回，不抛飞。 */
  tools: {
    run: (
      sessionId: string,
      name: string,
      args: Record<string, unknown>,
    ) => Promise<{
      content?: string
      output?: unknown
      isError?: boolean
      error?: { code?: string; message?: string }
      image?: { data: string; mimeType: string }
    }>
  }
  /** 工具清单（供 LLM 选择）。`text` 是本轮输入，`workspacePath` 供技能 allowed-tools 收缩；`sessionId` 让 bot 专属工具只在 bot 会话出现。 */
  toolList: (text: string, workspacePath?: string, sessionId?: string) => Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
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
  /**
   * P1-6：回合结束但计划未完成时返回未完成项统计；没有计划 / 全部完成时
   * 返回 undefined。返回 `openSteps > 0` 时会话进入 `stopped` 终态。
   */
  planStopped?: (sessionId: string) => { openSteps: number; done: number; total: number; focusStep?: string } | undefined
  /** P1-6：继续执行时取下一个未完成步骤的 prompt；没有则 undefined。 */
  planNextStep?: (sessionId: string) => string | undefined
  /** P2-36：回合开始前打 git 快照（工作区是 git 仓库时）。 */
  turnCheckpoint?: (sessionId: string) => void
  /**
   * 回合正常结束（模型给出最终答复）时，把已批准计划里剩下的条目补成 completed。
   * 计划清单只是辅助，不能让残留的 pending 条目把会话钉在 stopped 终态里反复「继续」。
   */
  completePlan?: (sessionId: string) => void
  /**
   * 任务清单（todo_write）里还有未完成项时返回统计；没有清单或全部完成时返回 undefined。
   * 用于「任务没做完就自动续跑」，避免用户必须手动回复「继续」。
   */
  todoOpen?: (
    sessionId: string,
  ) => { pending: number; inProgress: number; focus?: string; items?: string[] } | undefined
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
  source: { provider: string; model: string; fallbackFrom?: string; reason?: string },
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
  /** P1-27：节流落库定时器。 */
  private persistTimer: ReturnType<typeof setTimeout> | undefined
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
  /** 单会话消息队列（P1-5）。 */
  private readonly queue: SessionQueue
  /** 当前正在执行的队列项（sessionId -> itemId）。 */
  private readonly activeQueueItem = new Map<string, string>()
  /** P2-7：任务中心（可选；由 index.ts 注入）。 */
  private taskCenter: TaskCenter | undefined

  setTaskCenter(center: TaskCenter): void {
    this.taskCenter = center
  }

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
    this.queue = new SessionQueue(path.join(ensureDataDir(), 'session_queue.json'))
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

  /**
   * 节流落库（P1-27）：回合内每一步都全量写分片会把长会话拖慢。
   * 1 秒内多次调用只写一次；回合收尾仍走同步 `persist()`。
   */
  private persistSoon(): void {
    if (this.persistTimer !== undefined) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      this.persist()
    }, 1_000)
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref()
  }

  /** 立即落库：取消待写的节流定时器。 */
  private persistNow(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.persist()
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
      ...(record.state === undefined ? {} : { state: record.state }),
      ...(record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset }),
      ...(record.cwd.length === 0 ? {} : { cwd: record.cwd }),
      ...(record.botId === undefined ? {} : { botId: record.botId }),
      ...(record.botChatKind === undefined ? {} : { botChatKind: record.botChatKind }),
      // P1-2：会话树。列表行据此把分支挂到父会话下。
      ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
      ...(record.forkPointSeq === undefined ? {} : { forkPointSeq: record.forkPointSeq }),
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

  create(payload: {
    workspaceId?: string
    cwd?: string
    sessionId?: string
    agentPreset?: string
    title?: string
    botId?: string
    botChatKind?: SessionRecord['botChatKind']
    botItemId?: string
  }): { sessionId: string; agentPreset?: string } {
    const sessionId = payload.sessionId && payload.sessionId.length > 0 ? payload.sessionId : newId()
    if (this.records.some((r) => r.sessionId === sessionId)) {
      throw new RpcFailure('session-conflict', `session "${sessionId}" already exists`, { sessionId, requestedCwd: '', existingCwd: '' })
    }
    const now = Date.now()
    const workspaceId = payload.workspaceId ?? 'default'
    const record: SessionRecord = {
      sessionId,
      title: typeof payload.title === 'string' ? payload.title.trim().slice(0, 200) : '',
      titleAuto: typeof payload.title === 'string' && payload.title.trim().length > 0 ? false : true,
      workspaceId,
      // 框架里会话的 cwd = 工作区目录；composer 的「已绑定」判定读它，
      // 缺了会一直停在未绑定态（模型选择器锁死）。
      cwd: payload.cwd ?? this.workspacePath?.(workspaceId) ?? '',
      agentPreset: payload.agentPreset,
      ...(payload.botId === undefined ? {} : { botId: payload.botId }),
      ...(payload.botChatKind === undefined ? {} : { botChatKind: payload.botChatKind }),
      ...(payload.botItemId === undefined ? {} : { botItemId: payload.botItemId }),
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
      ...(payload.botId === undefined ? {} : { botId: payload.botId }),
      ...(payload.botChatKind === undefined ? {} : { botChatKind: payload.botChatKind }),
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

  /** 删除会话（子智能体重试清理孤儿会话用）。 */
  remove(sessionId: string): { removed: boolean } {
    const index = this.records.findIndex((item) => item.sessionId === sessionId)
    if (index < 0) return { removed: false }
    this.records.splice(index, 1)
    this.dirty.delete(sessionId)
    try {
      fs.rmSync(this.shardFile(sessionId), { force: true })
    } catch {
      /* 分片已被删除 */
    }
    this.persist()
    return { removed: true }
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

  /** P1-8：会话的工具白名单（父能力交集用）。 */
  toolAllowlistOf(sessionId: string): string[] | undefined {
    return this.records.find((item) => item.sessionId === sessionId)?.toolAllowlist
  }

  /** 会话所属工作区（记忆 scope 等需要按工作区落库的场景）。 */
  workspaceOf(sessionId: string): string | undefined {
    return this.records.find((item) => item.sessionId === sessionId)?.workspaceId
  }

  /** P1-8：会话的写范围（子智能体能力交集）。 */
  writeScopeOf(sessionId: string): string[] | undefined {
    return this.records.find((item) => item.sessionId === sessionId)?.writeScope
  }

  /** P1-8：给子会话写入能力交集结果（工具面 / 写范围）。 */
  setSubagentCaps(
    sessionId: string,
    caps: { tools?: string[]; writeScope?: string[] },
  ): void {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return
    if (caps.tools !== undefined) record.toolAllowlist = [...new Set(caps.tools)]
    if (caps.writeScope !== undefined) record.writeScope = [...caps.writeScope]
    this.dirty.add(sessionId)
    this.persist()
  }

  /** 会话属于哪个 bot（P0 bot 内核）；普通会话返回 undefined。 */
  botIdOf(sessionId: string): string | undefined {
    return this.records.find((item) => item.sessionId === sessionId)?.botId
  }

  /** 是否还存在（bot.homeChat 复用时校验）。 */
  hasSession(sessionId: string): boolean {
    return this.records.some((item) => item.sessionId === sessionId)
  }

  /** 修改 bot 会话种类（bot.newChat 把旧 home 转普通 chat）。 */
  setBotKind(sessionId: string, kind: NonNullable<SessionRecord['botChatKind']>): void {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return
    record.botChatKind = kind
    this.dirty.add(sessionId)
    this.persist()
  }

  /** 最近一个回合的输出 token（子智能体配额用）。 */
  tokenUsageOf(sessionId: string): number {
    const record = this.records.find((item) => item.sessionId === sessionId)
    // P1-21：返回会话累计 token。之前只返回最后一轮，10 轮各不超配额、
    // 合计超了也检测不到。
    return record?.totalTokens ?? record?.turnTokens ?? 0
  }

  /** 会话累计成本（美元，P2-37）。 */
  costUsageOf(sessionId: string): number {
    return this.records.find((item) => item.sessionId === sessionId)?.totalCost ?? 0
  }

  /** P2-9：最近一回合的分段耗时（模型 / 工具 / 总计）。 */
  turnTimingOf(sessionId: string): SessionRecord['turnTiming'] | undefined {
    return this.records.find((item) => item.sessionId === sessionId)?.turnTiming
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
  stateOf(sessionId: string): 'idle' | 'running' | 'waiting-approval' | 'stopped' | 'error' {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return 'idle'
    if (record.state !== undefined) return record.state
    return record.running ? 'running' : 'idle'
  }

  /**
   * 恢复上次回合：取 `llmMessages` 里最后一条用户消息重发。
   * 用于崩溃 / 取消后想接着跑，而不是让用户重新描述任务。
   */
  resume(sessionId: string, mode: 'continue' | 'retry' = 'continue'): { accepted: true; continued?: boolean } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    // P1-6：stopped 状态只续未完成步骤，已完成步骤不重跑。
    if (record.stopped !== undefined && mode === 'continue') {
      const next = this.enhancements?.planNextStep?.(sessionId)
      if (next !== undefined) {
        record.stopped = undefined
        record.state = 'idle'
        void this.prompt(sessionId, {
          mode: 'queue',
          content: [{ type: 'text', text: next }],
        }).catch((error: unknown) => {
          console.error(`[wexora-server] session "${sessionId}" 继续执行失败：`, error)
        })
        return { accepted: true, continued: true }
      }
    }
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

  // ------------------------------------------------------------------ 上下文预算（P1-1 / P1-2 / P1-3）

  /** P1-7：设置会话备注（走 user 通道，不提升权限）。 */
  setNote(sessionId: string, note: string): { note: string } {
    const record = this.record(sessionId)
    record.sessionNote = note.slice(0, 4_000)
    this.append(record, 'session/note', { note: record.sessionNote })
    this.dirty.add(sessionId)
    this.persist()
    return { note: record.sessionNote }
  }

  /** P1-10：设置回合级预算。传 0 / undefined 表示不限。 */
  setBudget(
    sessionId: string,
    budgetTokens?: number,
    budgetCost?: number,
  ): { budgetTokens?: number; budgetCost?: number } {
    const record = this.record(sessionId)
    if (budgetTokens === undefined || budgetTokens <= 0) delete record.budgetTokens
    else record.budgetTokens = Math.floor(budgetTokens)
    if (budgetCost === undefined || budgetCost <= 0) delete record.budgetCost
    else record.budgetCost = budgetCost
    this.append(record, 'session/budget', {
      budgetTokens: record.budgetTokens ?? null,
      budgetCost: record.budgetCost ?? null,
    })
    this.dirty.add(sessionId)
    this.persist()
    return {
      ...(record.budgetTokens === undefined ? {} : { budgetTokens: record.budgetTokens }),
      ...(record.budgetCost === undefined ? {} : { budgetCost: record.budgetCost }),
    }
  }

  /** P1-10：读回合级预算。 */
  budget(sessionId: string): { budgetTokens?: number; budgetCost?: number } {
    const record = this.record(sessionId)
    return {
      ...(record.budgetTokens === undefined ? {} : { budgetTokens: record.budgetTokens }),
      ...(record.budgetCost === undefined ? {} : { budgetCost: record.budgetCost }),
    }
  }

  /** P1-7：项目提示词通道的提供方（由 index.ts 接到 settings）。 */
  private projectChannelProvider: (() => ProjectChannel | undefined) | undefined

  setProjectChannelProvider(provider: () => ProjectChannel | undefined): void {
    this.projectChannelProvider = provider
  }

  /**
   * P1-3：是否把上一轮推理内容回灌模型（由 index.ts 接到 settings）。
   *
   * 默认关闭：推理内容是模型内部产物，回灌会多花 token。开启后 Anthropic
   * 会带签名回传 thinking 块（签名缺失时上游直接 400，所以只在有签名时回传）。
   */
  private reasoningContextProvider: (() => boolean) | undefined

  setReasoningContextProvider(provider: () => boolean): void {
    this.reasoningContextProvider = provider
  }

  private keepReasoning(): boolean {
    try {
      return this.reasoningContextProvider?.() === true
    } catch {
      return false
    }
  }

  /**
   * P1-4：推理预算（token）。0 / undefined = 不启用扩展思考。
   * 由 index.ts 接到 settings（`agent-context.thinkingBudget`）。
   */
  private thinkingBudgetProvider: (() => number | undefined) | undefined

  setThinkingBudgetProvider(provider: () => number | undefined): void {
    this.thinkingBudgetProvider = provider
  }

  private thinkingBudget(): number | undefined {
    try {
      const value = this.thinkingBudgetProvider?.()
      return typeof value === 'number' && value > 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  /** P2-2：提示词包提供方（id → 已发布版本的 layers）。 */
  private promptPackProvider:
    | ((id: string) => { system?: string; project?: string; session?: string } | undefined)
    | undefined

  setPromptPackProvider(
    provider: (id: string) => { system?: string; project?: string; session?: string } | undefined,
  ): void {
    this.promptPackProvider = provider
  }

  /** P2-2：绑定 / 解绑提示词包。 */
  bindPromptPack(sessionId: string, packId: string | undefined): { promptPackId?: string } {
    const record = this.record(sessionId)
    record.promptPackId = packId
    this.append(record, 'session/prompt-pack', { packId: packId ?? null })
    this.dirty.add(sessionId)
    this.persist()
    return packId === undefined ? {} : { promptPackId: packId }
  }

  /** P1-7：读工作区的项目提示词文件（WEXORA.md / AGENTS.md）。 */
  private readProjectPrompt(cwd: string): PromptFile | undefined {
    for (const name of ['WEXORA.md', 'AGENTS.md']) {
      try {
        const file = path.join(cwd, name)
        if (!fs.existsSync(file)) continue
        const parsed = parsePromptFile(fs.readFileSync(file, 'utf8'))
        if (parsed.guidance !== undefined || parsed.hook !== undefined) return parsed
      } catch {
        /* 读不到就跳过 */
      }
    }
    return undefined
  }

  /** P1-7：项目通道。默认 user（不可信），只有显式信任才 developer。 */
  private projectChannel(): ProjectChannel {
    try {
      return this.projectChannelProvider?.() === 'developer' ? 'developer' : 'user'
    } catch {
      return 'user'
    }
  }

  /**
   * 当前上下文用量。优先返回最近一次请求算出的值；没有缓存时按现有
   * `llmMessages` 现算（工具面按空算，会略低于真实值）。
   */
  contextUsage(sessionId: string): ContextUsage | undefined {
    const record = this.record(sessionId)
    if (record.contextUsage !== undefined) return record.contextUsage
    const selection = this.currentSelection(sessionId)
    const model = selection?.model ?? ''
    const window = modelContextWindow(model, BUILTIN_PROVIDERS)
    return buildContextUsage({
      system: '',
      history: record.llmMessages ?? [],
      userText: '',
      tools: [],
      model,
      window,
    })
  }

  /**
   * 立即压缩（P1-2）：把当前 `llmMessages` 交给 LLM 生成摘要，清空历史，
   * 下一轮只带摘要 + 本轮输入。压缩前自动打检查点，可回滚。
   */
  async compact(sessionId: string): Promise<{ summary: string; before: number; after: number }> {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const messages = record.llmMessages ?? []
    if (messages.length === 0) {
      return { summary: record.historySummary ?? '', before: 0, after: 0 }
    }
    this.checkpoint(sessionId)
    const before = messages.length
    let summary = ''
    if (this.enhancements?.summarize !== undefined) {
      try {
        summary = (await this.enhancements.summarize(sessionId, messages)).trim()
      } catch (error) {
        console.warn('[wexora-server] 手动压缩失败：', error)
      }
    }
    record.historySummary = summary.slice(0, 2_000)
    record.llmMessages = []
    record.lastCompact = {
      at: Date.now(),
      before,
      after: 0,
      summaryChars: record.historySummary.length,
    }
    this.append(record, 'session/compact', {
      before,
      after: 0,
      summaryChars: record.historySummary.length,
      manual: true,
    })
    this.dirty.add(sessionId)
    this.persist()
    return { summary: record.historySummary, before, after: 0 }
  }

  /**
   * 把若干轮移出上下文（P1-3）。只影响发给模型的历史，聊天记录 / 事件流
   * 原样保留；下一次提问前可 `contextUndo` 撤销。
   */
  contextExclude(sessionId: string, turns: readonly number[]): { excluded: number[] } {
    const record = this.record(sessionId)
    const valid = [...new Set(turns.filter((turn) => Number.isInteger(turn) && turn > 0))]
    record.contextExcludedUndo = {
      turns: [...(record.contextExcludedTurns ?? [])],
      at: Date.now(),
    }
    record.contextExcludedTurns = valid
    this.append(record, 'session/context-excluded', { turns: valid })
    this.dirty.add(sessionId)
    this.persist()
    return { excluded: valid }
  }

  /** 把若干轮放回上下文（P1-3）。 */
  contextInclude(sessionId: string, turns: readonly number[]): { excluded: number[] } {
    const record = this.record(sessionId)
    const remove = new Set(turns.filter((turn) => Number.isInteger(turn)))
    const next = (record.contextExcludedTurns ?? []).filter((turn) => !remove.has(turn))
    record.contextExcludedUndo = {
      turns: [...(record.contextExcludedTurns ?? [])],
      at: Date.now(),
    }
    record.contextExcludedTurns = next
    this.append(record, 'session/context-included', { turns: [...remove] })
    this.dirty.add(sessionId)
    this.persist()
    return { excluded: next }
  }

  /** 清空「移出上下文」列表（P1-3）。 */
  contextClear(sessionId: string): { excluded: number[] } {
    const record = this.record(sessionId)
    record.contextExcludedUndo = {
      turns: [...(record.contextExcludedTurns ?? [])],
      at: Date.now(),
    }
    record.contextExcludedTurns = []
    this.append(record, 'session/context-cleared', {})
    this.dirty.add(sessionId)
    this.persist()
    return { excluded: [] }
  }

  /**
   * 撤销上一次「移出上下文」操作（P1-3）。超过 10 分钟不接受，避免用户
   * 以为还能撤回、实际已经按新上下文跑过很多轮。
   */
  contextUndo(sessionId: string): { excluded: number[]; restored: boolean } {
    const record = this.record(sessionId)
    const undo = record.contextExcludedUndo
    if (undo === undefined || Date.now() - undo.at > 10 * 60_000) {
      return { excluded: record.contextExcludedTurns ?? [], restored: false }
    }
    record.contextExcludedTurns = [...undo.turns]
    record.contextExcludedUndo = undefined
    this.append(record, 'session/context-undo', { turns: undo.turns })
    this.dirty.add(sessionId)
    this.persist()
    return { excluded: record.contextExcludedTurns, restored: true }
  }

  // ------------------------------------------------------------------ 消息排队（P1-5）

  /**
   * 入队。运行中的会话调用 `prompt()` 会走到这里；空闲会话直接跑，不排队。
   */
  enqueue(sessionId: string, payload: {
    content: string
    requestId?: string
    attachments?: QueueItem['attachments']
    model?: QueueItem['model']
  }): { queued: true; position: number; itemId: string } {
    this.record(sessionId)
    const { item, position } = this.queue.enqueue({
      sessionId,
      requestId: payload.requestId ?? newId(),
      content: payload.content,
      attachments: payload.attachments,
      model: payload.model,
    })
    this.append(this.record(sessionId), 'session/queue-enqueued', { itemId: item.id, position })
    this.persist()
    this.publishQueue(sessionId)
    return { queued: true, position, itemId: item.id }
  }

  queueView(sessionId: string): { items: QueueItem[]; paused: boolean; reason?: string } {
    this.record(sessionId)
    return this.queue.list(sessionId)
  }

  /**
   * 把队列快照推给客户端。框架的 QueueDock 只认 mux 上的 `session/queue` 帧；
   * 之前只发 `session/queue-enqueued` 事件，客户端镜像永远为空——运行中发的
   * 消息显示「排队发送」后就消失，不能编辑 / 删除 / 插话（P0-3）。
   */
  private publishQueue(sessionId: string): void {
    const view = this.queue.list(sessionId)
    const items = view.items
      .filter((item) => item.status === 'pending')
      .map((item) => ({
        id: item.id,
        message: {
          id: item.requestId,
          role: 'user' as const,
          content: [{ type: 'text' as const, text: item.content }],
          source: { kind: 'user' },
        },
        placement: 'queued' as const,
      }))
    eventBus.publish('mux', 'session/queue', { type: 'session/queue', sessionId, items })
  }

  queueUpdate(
    sessionId: string,
    id: string,
    patch: { content?: string; attachments?: QueueItem['attachments']; model?: QueueItem['model'] },
  ): QueueItem {
    const item = this.queue.update(sessionId, id, patch)
    if (item === undefined) {
      throw new RpcFailure('queue-item-not-found', `queue item "${id}" not found or already started`, { sessionId, id })
    }
    this.persist()
    this.publishQueue(sessionId)
    return item
  }

  queueRemove(sessionId: string, id: string): { removed: boolean } {
    const removed = this.queue.remove(sessionId, id)
    this.persist()
    this.publishQueue(sessionId)
    return { removed }
  }

  queueReorder(sessionId: string, ids: readonly string[]): { items: QueueItem[] } {
    const view = this.queue.reorder(sessionId, ids)
    this.publishQueue(sessionId)
    return { items: view.items }
  }

  /**
   * 把某条排队消息提到队首并打断当前回合（框架 QueueDock 的逐条 steer）。
   * Wexora 的 steer 语义是「中断当前回合，让这条消息成为下一轮」。
   */
  queueSteer(sessionId: string, id: string): { accepted: true } {
    const view = this.queue.list(sessionId)
    const target = view.items.find((item) => item.id === id && item.status === 'pending')
    if (target === undefined) {
      throw new RpcFailure('queue-item-not-found', `queue item "${id}" not found or already started`, { sessionId, id })
    }
    const ids = [
      target.id,
      ...view.items.filter((item) => item.id !== target.id && item.status === 'pending').map((item) => item.id),
    ]
    this.queue.reorder(sessionId, ids)
    this.publishQueue(sessionId)
    const inFlight = this.running.get(sessionId)
    if (inFlight !== undefined) inFlight.abort()
    return { accepted: true }
  }

  queueResume(sessionId: string): { items: QueueItem[]; paused: boolean } {
    const view = this.queue.resume(sessionId)
    this.publishQueue(sessionId)
    this.dispatchQueue(sessionId)
    return { items: view.items, paused: view.paused }
  }

  /** 领取队首并启动；回合收尾时由 `finally` 完成 / 失败并继续派发。 */
  private dispatchQueue(sessionId: string): void {
    if (this.running.has(sessionId)) return
    if (this.queue.isPaused(sessionId)) return
    const next = this.queue.claim(sessionId)
    if (next === undefined) return
    this.activeQueueItem.set(sessionId, next.id)
    // 领取后从 QueueDock 消失（status 变为 starting）。
    this.publishQueue(sessionId)
    void this.prompt(sessionId, {
      mode: 'queue',
      content: [{ type: 'text', text: next.content }],
      ...(next.model === undefined
        ? {}
        : { provider: next.model.provider, model: next.model.model, reasoningEffort: next.model.reasoningEffort }),
    }).catch((error: unknown) => {
      this.activeQueueItem.delete(sessionId)
      this.queue.fail(sessionId, next.id, error instanceof Error ? error.message : String(error))
      this.queue.pause(sessionId, 'turn-failed')
    })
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

  /** P4-18 / P6：列出会话检查点（只读摘要，不返回 LLM 上下文）。 */
  checkpoints(sessionId: string): { sessionId: string; checkpoints: Array<{
    id: string
    createdAt: number
    turn: number
    messagesLength: number
    seq: number
    hasHistorySummary: boolean
  }> } {
    const record = this.record(sessionId)
    return {
      sessionId,
      checkpoints: (record.checkpoints ?? []).map((item) => ({
        id: item.id,
        createdAt: item.createdAt,
        turn: item.turn,
        messagesLength: item.messagesLength,
        seq: item.seq,
        hasHistorySummary: item.historySummary !== undefined,
      })),
    }
  }

  cancel(sessionId: string): { accepted: true } {
    const controller = this.running.get(sessionId)
    if (controller !== undefined) controller.abort()
    this.running.delete(sessionId)
    // P1-5：停止当前回合时暂停队列，保留未启动项，等用户「继续执行」。
    this.queue.pause(sessionId, 'cancelled')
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
    // P3-3：图片附件以 base64 data URL 内嵌，导出的 Markdown 自包含，
    // 外部渲染器（Typora / GitHub / VS Code）都能直接显示。
    const images = (record.attachments ?? []).filter((item) => item.mimeType.startsWith('image/'))
    if (images.length > 0) {
      lines.push('## 附件', '')
      for (const attachment of images) {
        try {
          const data = fs.readFileSync(attachment.path).toString('base64')
          lines.push(`![${attachment.name}](data:${attachment.mimeType};base64,${data})`, '')
        } catch {
          lines.push(`（附件读取失败：${attachment.name}）`, '')
        }
      }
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
    // P1-2：分支只继承分叉点之前的 LLM 上下文。原来整段克隆会让分支
    // 「记得」分叉之后发生的事，对比两个方案时结论会被污染。
    const forkTurn = events.reduce((max, event) => {
      const turn = (event.data as { turn?: unknown } | undefined)?.turn
      return typeof turn === 'number' && turn > max ? turn : max
    }, 0)
    const inherited = (source.llmMessages ?? []).filter(
      (message) => message.turn === undefined || message.turn <= forkTurn,
    )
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
      llmMessages: structuredClone(inherited),
      // P1-2：会话树。
      parentSessionId: sessionId,
      forkPointSeq: seq,
      checkpoints: [],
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

  // ------------------------------------------------------------------ P1-2：会话树

  /** 直接子会话（`forkAt` 产生的分支）。 */
  children(sessionId: string): Array<{
    sessionId: string
    title: string
    forkPointSeq: number
    createdAt: number
    updatedAt: number
  }> {
    return this.records
      .filter((record) => record.parentSessionId === sessionId)
      .map((record) => ({
        sessionId: record.sessionId,
        title: record.title,
        forkPointSeq: record.forkPointSeq ?? 0,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * 会话树：从根到所有后代。`sessionId` 缺省时返回全部根会话的树。
   *
   * 深度上限 8：分支套分支是真实需求，但没有上限会让一次误操作生成
   * 指数级的树。
   */
  tree(sessionId?: string): Array<{
    sessionId: string
    title: string
    forkPointSeq?: number
    children: unknown[]
  }> {
    const build = (id: string, depth: number): { sessionId: string; title: string; forkPointSeq?: number; children: unknown[] } => {
      const record = this.records.find((item) => item.sessionId === id)
      return {
        sessionId: id,
        title: record?.title ?? '',
        ...(record?.forkPointSeq === undefined ? {} : { forkPointSeq: record.forkPointSeq }),
        children: depth >= 8 ? [] : this.children(id).map((child) => build(child.sessionId, depth + 1)),
      }
    }
    if (sessionId !== undefined && sessionId.length > 0) return [build(sessionId, 0)]
    return this.records
      .filter((record) => record.parentSessionId === undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((record) => build(record.sessionId, 0))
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

  /**
   * P2-5：调用链火焰图数据。把扁平事件流折叠成 turn → step → tool 的树，
   * 每层带耗时；未闭合的区间**不填 0**（`durationMs` 缺省），避免把
   * 「没记录」伪装成「 instantaneous」。
   */
  traceTree(sessionId: string, limit = 2_000): {
    sessionId: string
    turns: Array<{
      turn: number
      startedAt: number
      durationMs?: number
      steps: Array<{
        step: number
        startedAt: number
        durationMs?: number
        text: string
        tools: Array<{ callId: string; name: string; startedAt: number; durationMs?: number; isError: boolean }>
      }>
    }>
    truncated: boolean
  } {
    const record = this.record(sessionId)
    const events = record.events.slice(-Math.max(1, Math.min(5_000, limit)))
    type ToolNode = { callId: string; name: string; startedAt: number; durationMs?: number; isError: boolean }
    type StepNode = { step: number; startedAt: number; durationMs?: number; text: string; tools: ToolNode[] }
    type TurnNode = { turn: number; startedAt: number; durationMs?: number; steps: StepNode[] }
    const turns: TurnNode[] = []
    const turnMap = new Map<number, TurnNode>()
    const stepMap = new Map<string, StepNode>()
    const toolBySeq = new Map<number, ToolNode>()
    for (const event of events) {
      const data = (event.data ?? {}) as Record<string, unknown>
      switch (event.type) {
        case 'turn/start': {
          const turn: TurnNode = { turn: Number(data.turn ?? 0), startedAt: event.time, steps: [] }
          turns.push(turn)
          turnMap.set(turn.turn, turn)
          break
        }
        case 'step/start': {
          const turn = turnMap.get(Number(data.turn ?? 0))
          if (turn === undefined) break
          const step: StepNode = { step: Number(data.step ?? 0), startedAt: event.time, text: '', tools: [] }
          turn.steps.push(step)
          stepMap.set(`${String(data.turn)}:${String(data.step)}`, step)
          break
        }
        case 'tool/call': {
          const step = stepMap.get(`${String(data.turn)}:${String(data.step)}`)
          if (step === undefined) break
          const tool: ToolNode = {
            callId: String(data.callId ?? ''),
            name: String(data.name ?? ''),
            startedAt: event.time,
            isError: false,
          }
          step.tools.push(tool)
          toolBySeq.set(event.seq, tool)
          break
        }
        case 'tool/result': {
          const source = event.sourceEventSeqs?.[0]
          const tool = source === undefined ? undefined : toolBySeq.get(source)
          if (tool === undefined) break
          tool.durationMs = Math.max(0, event.time - tool.startedAt)
          tool.isError = data.error !== undefined
          break
        }
        case 'assistant/message': {
          const message = data.message as { content?: unknown } | undefined
          const content = message?.content
          const text = Array.isArray(content)
            ? content
                .map((block) =>
                  block !== null && typeof block === 'object' && 'text' in block
                    ? String((block as { text?: unknown }).text ?? '')
                    : '',
                )
                .join('')
            : typeof content === 'string'
              ? content
              : ''
          const step =
            stepMap.get(`${String(data.turn)}:${String(data.step)}`) ??
            [...stepMap.values()].at(-1)
          if (step !== undefined && text.length > 0) step.text += text
          break
        }
        case 'step/end': {
          const step = stepMap.get(`${String(data.turn)}:${String(data.step)}`)
          if (step !== undefined) step.durationMs = Math.max(0, event.time - step.startedAt)
          break
        }
        case 'turn/end': {
          const turn = turnMap.get(Number(data.turn ?? record.turn ?? 0))
          if (turn !== undefined) turn.durationMs = Math.max(0, event.time - turn.startedAt)
          break
        }
        default:
          break
      }
    }
    return { sessionId, turns, truncated: record.events.length > events.length }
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

  /** 最近一条 assistant 消息的纯文本（automation run / 子智能体 report 用）。 */
  finalText(sessionId: string): string | undefined {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return undefined
    for (let index = record.events.length - 1; index >= 0; index -= 1) {
      const event = record.events[index]
      if (event.type !== 'assistant/message') continue
      const message = (event.data as { message?: { content?: unknown } } | undefined)?.message
      const content = message?.content
      if (!Array.isArray(content)) continue
      const text = content
        .filter((block): block is { type: string; text: string } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string')
        .map((block) => block.text)
        .join('')
      if (text.length > 0) return text
    }
    return undefined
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
   * P2-1：回合结束遥测快照。只读，不触发持久化。
   * 预设治理用它聚合使用率 / 成本 / 轮次 / 错误状态。
   */
  telemetryOf(sessionId: string): {
    sessionId: string
    agentPreset?: string
    turn: number
    totalTokens: number
    totalCost: number
    state: 'idle' | 'running' | 'waiting-approval' | 'stopped' | 'error'
  } | null {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return null
    return {
      sessionId,
      ...(record.agentPreset === undefined ? {} : { agentPreset: record.agentPreset }),
      turn: record.turn ?? 0,
      totalTokens: record.totalTokens ?? 0,
      totalCost: record.totalCost ?? 0,
      state: this.stateOf(sessionId),
    }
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
      /** 客户端消息 id（P1-5 队列去重 / 回执对齐）。 */
      requestId?: string
      signal?: AbortSignal
    },
  ): Promise<{ accepted: true; queued?: boolean; position?: number; itemId?: string }> {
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

    // P1-5：运行中的会话走「下一轮排队」，不阻塞当前回合。排队消息在进入
    // 自己的回合前不会进入当前模型上下文。
    if (record.running && mode === 'queue') {
      const queued = this.enqueue(sessionId, {
        content: textContent,
        requestId: payload.requestId,
        ...(payload.provider === undefined || payload.model === undefined
          ? {}
          : {
              model: {
                provider: payload.provider,
                model: payload.model,
                ...(payload.reasoningEffort === undefined ? {} : { reasoningEffort: payload.reasoningEffort }),
              },
            }),
      })
      return { accepted: true, ...queued }
    }

    const run = async (): Promise<{ accepted: true }> => {
      // 新回合开始：清掉上一回合的「已被 cancel 收束」标记。
      this.closedTurns.delete(sessionId)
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
      // P1-1：预设的 limits 是运行时硬边界（不是提示词建议）。
      const presetConfig = (() => {
        try {
          return this.enhancements?.agentPresetConfig?.(record.sessionId)
        } catch {
          return undefined
        }
      })()
      // 硬边界失败时必须把会话恢复成 idle：否则用户改完预设也修不好
      // 一个永远停在 running 的会话（旧实现直接 throw，跳过了收尾）。
      const failLimit = (message: string, details: Record<string, unknown>): never => {
        payload.signal?.removeEventListener('abort', onAbort)
        this.running.delete(sessionId)
        record.running = false
        record.state = 'idle'
        this.dirty.add(sessionId)
        // 只 throw 不够：prompt 立即返回 accepted，失败仅进服务端日志，
        // 用户会看到「什么都没发生」。补一条可见说明 + turn/end 错误。
        try {
          this.emit(
            record,
            'assistant/message',
            {
              turn,
              step: 1,
              message: createAssistantMessage(
                [{ type: 'text', text: `（${message}）` }],
                this.currentSelection(sessionId) ?? { provider: 'system', model: 'preset-limit' },
              ),
            },
            { surfaceOp: 'append' },
          )
          this.emitTurnEnd(record, turn, { kind: 'error', error: { code: 'preset-limit-exceeded', message } })
        } catch {
          /* 事件写入失败不影响限额语义 */
        }
        this.persist()
        eventBus.publishHost('host/session-status', { type: 'host/session-status', sessionId, running: false })
        throw new RpcFailure('preset-limit-exceeded', message, details)
      }
      const maxTurns = presetConfig?.limits?.maxTurns
      if (maxTurns !== undefined && turn > maxTurns) {
        failLimit(`Agent 预设达到最大回合数 ${maxTurns}`, { preset: record.agentPreset ?? null, maxTurns, turn })
      }
      const maxCostUsd = presetConfig?.limits?.maxCostUsd
      if (maxCostUsd !== undefined && (record.totalCost ?? 0) >= maxCostUsd) {
        failLimit(`Agent 预设达到成本上限 ${maxCostUsd}`, { preset: record.agentPreset ?? null, maxCostUsd, totalCost: record.totalCost ?? 0 })
      }
      let turnFailure: { kind: 'error'; code?: string; message?: string } | { kind: 'aborted' } | undefined
      // P1-23：供外层 catch 落库（流式抛错时走不到回合收尾的持久化）。
      let turnContext: LlmMessage[] | undefined
      try {
        if (record.title.length === 0) {
          record.title = content.slice(0, 40)
          record.titleAuto = true
        }
        record.turn = turn
        record.turnTokens = 0
        this.dirty.add(sessionId)
        // P2-36：回合开始前自动打 git 快照。之前只能手动 git_checkpoint，
        // agent 改乱代码后用户没有「回到回合前」的入口。
        try {
          this.enhancements?.turnCheckpoint?.(sessionId)
        } catch {
          /* 非 git 仓库 / git 不可用 */
        }
        // 回合检查点：保存用户输入前的消息 / 上下文，供回滚用。
        this.checkpoint(sessionId)
        this.emit(record, 'turn/start', { turn, promptVersion: SYSTEM_PROMPT_VERSION })
        // P2-7：任务中心登记回合。
        this.taskCenter?.upsert({
          id: `turn:${sessionId}:${turn}`,
          kind: 'turn',
          refId: sessionId,
          sessionId,
          title: content.slice(0, 60) || `回合 ${turn}`,
          status: 'running',
        })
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
        let allTools = this.enhancements?.toolList(content, record.cwd, sessionId) ?? []
        // P1-1：预设 tools.allow / tools.deny 是硬边界；空 allow 表示不限制。
        const presetTools = presetConfig?.tools
        if (presetTools !== undefined) {
          const allow = new Set(presetTools.allow ?? [])
          const deny = new Set(presetTools.deny ?? [])
          allTools = allTools.filter((tool) => !deny.has(tool.name) && (allow.size === 0 || allow.has(tool.name)))
        }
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
        const preset = this.enhancements?.agentPreset(sessionId) ?? ''
        let skillPrompt = this.enhancements?.skillsPrompt(content, record.cwd, sessionId) ?? ''
        // 长期记忆：与技能同级的系统提示片段（A4 的 memory 服务经此注入）。
        const memoryPrompt = this.enhancements?.memoryPrompt?.(sessionId, content, record.workspaceId) ?? ''
        // bot 身份 / 记忆 / 规则（P0）：插在记忆之后、动态环境之前。
        const botPrompt = this.enhancements?.botPrompt?.(sessionId) ?? ''
        // 动态环境：工作目录 / 当前时间 / 工具清单。让模型知道自己在哪、能用
        // 哪些工具，避免发明不存在的工具名（`pws` / `tool.run` 之类）。
        const envPrompt = environmentPrompt(record.cwd, tools)
        // P1-9：首问收缩技能 / 工具清单，降低首字延迟。
        if (turn === 1 && skillPrompt.length > 0) {
          skillPrompt = shrinkForFirstTurn({
            skills: skillPrompt,
            toolNames: tools.map((tool) => tool.name),
            limit: 3,
          }).skills
        }
        // P1-7：提示词分层。项目文件默认走 user 通道；只有管理员显式信任
        // （projectChannel = developer）才进 system。contract / identity 不参与合并。
        // P2-2：绑定了提示词包的会话，用包的 system / project / session 层；
        // 绑定包视为已发布、可信，project 层走 developer。
        const pack = record.promptPackId === undefined ? undefined : this.promptPackProvider?.(record.promptPackId)
        const built = buildPrompt({
          preset: pack?.system ?? preset,
          skills: skillPrompt,
          memory: memoryPrompt,
          bot: botPrompt,
          env: envPrompt,
          project: pack?.project !== undefined ? parsePromptFile(pack.project) : this.readProjectPrompt(record.cwd),
          projectChannel: pack?.project !== undefined ? 'developer' : this.projectChannel(),
          sessionNote: pack?.session ?? record.sessionNote,
        })
        const system = built.system
        // user 通道的内容作为本轮用户消息的前缀注入（不提升权限）。
        const llmUserText = built.user.length > 0 ? `${built.user}\n\n${textContent}` : textContent
        const userMessage = createUserMessage([textBlock(content)], { kind: 'user' })
        record.messages.push({ role: 'user', content: textContent, time: Date.now() })
        // 跨回合上下文：`session.prompt` 的 wire 只带本轮内容，历史必须由宿主
        // 补。上一轮成功结束时存下的 LlmMessage[] 是带 tool_calls / tool_call_id
        // 的完整形状；超出预算的旧消息交给 LLM 压缩成摘要，再拼本轮输入。
        // P1-1：预算按模型 contextWindow 算，不再只按字符拍阈值。
        const window = modelContextWindow(routed.model, BUILTIN_PROVIDERS)
        const compactAt = Math.max(1_000, Math.floor(window * 0.8))
        const historyBudget = Math.max(
          1_000,
          compactAt - estimateTokens(system) - estimateTools(tools) - estimateTokens(llmUserText),
        )
        const prepared = prepareHistory(record.llmMessages, {
          maxTokens: historyBudget,
          excludedTurns: record.contextExcludedTurns,
          // P1-7：按本轮问题做相关性保留，而不是无脑从旧往新丢。
          focus: llmUserText,
        })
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
          { role: 'user', turn, content: llmUserText, ...(images.length > 0 ? { images } : {}) },
        ]
        turnContext = llmMessages
        // P1-1：上下文用量落库，供 `session.contextUsage` / 占用环读取。
        record.contextUsage = buildContextUsage({
          system,
          history: llmMessages.slice(0, -1),
          userText: llmUserText,
          tools,
          model: routed.model,
          window,
        })

        let maxTokens = false
        let budgetWindowStart = 0
        let turnTokens = 0
        // P1-10：回合累计成本（美元），用于预算护栏。
        let turnCost = 0
        // P2-9：分段耗时（模型 / 工具），用于慢回合诊断。
        let modelMs = 0
        let toolMs = 0
        let stepCount = 0
        let hadTools = false
        // 空回复只重试一次：模型偶尔返回空内容且没有工具调用（上游截断 /
        // 长连接抖动）。直接收束会让用户看到「什么都没发生」。
        let emptyRetried = false
        // 计划里还有未完成步骤时自动续跑（不等用户点「继续」）。
        // nudgedForPlan：上一步刚发出过续跑提示；若下一步连工具都没调用，
        // 说明模型认为已完成（计划列表只是没更新），不再空转。
        // 模型停下但清单未完成时的提醒次数（最多 3 次，不是任务步数上限）。
        let planNudges = 0
        // 停滞保护（结果感知）：只有「工具名 + 参数 + 返回结果」都完全相同时
        // 才累计。单纯重复同一调用但结果在变（轮询进度 / 重试）不算停滞，
        // 避免把正常的长任务误杀。这不是任务步数上限。
        let lastToolResultSignature = ''
        let stagnantSteps = 0
        // 本回合最后一步是否给了最终答复（没有工具调用）。用于回合收尾时
        // 把计划清单补齐，避免残留 pending 条目把会话钉在 stopped 终态。
        let answeredWithoutTools = false
        const turnStartedAt = Date.now()
        // agent 工具循环：直到模型不再请求工具、用户取消、预算触发或撞上
        // P0-10 的硬上限。正常长任务会持续执行到完成，不会中途要求用户
        // 手动回复「继续」。
        let step = 0
        for (;;) {
          step += 1
          stepCount = step
          // P0-10：回合硬上限。到顶后给一条可见提示并收束，避免失控循环
          // 无限烧 token；用户回复「继续」即可接着做。
          if (step > 1 && (step > MAX_TURN_STEPS || Date.now() - turnStartedAt >= MAX_TURN_MS)) {
            const minutes = Math.round((Date.now() - turnStartedAt) / 60_000)
            const note =
              `（已达到本回合上限：${step - 1} 步 / ${minutes} 分钟。任务可能尚未完成，` +
              '请回复「继续」让我接着做。）'
            record.messages.push({ role: 'assistant', content: note, time: Date.now() })
            this.emit(
              record,
              'assistant/message',
              {
                turn,
                step,
                message: createAssistantMessage([textBlock(note)], {
                  provider: selection.provider,
                  model: selection.model,
                }),
              },
              { surfaceOp: 'append' },
            )
            break
          }
          this.emit(record, 'step/start', { turn, step })
          if (step === 1) this.emit(record, 'user/message', userMessage, { surfaceOp: 'append' })

          // P1-1：回合内自动压缩。工具循环里上下文随每步的工具结果增长，
          // 等到下一轮开头再压就晚了——长任务会在中途把窗口顶爆。
          // 只在第 2 步之后检查（第 1 步的上下文刚整理过）。
          if (step > 1) {
            const used = estimateTokens(system) + estimateTools(tools) + estimateMessages(llmMessages)
            if (used > compactAt) {
              const budget = Math.max(1_000, compactAt - estimateTokens(system) - estimateTools(tools))
              const prepared = prepareHistory(llmMessages, { maxTokens: budget })
              if (prepared.dropped.length > 0) {
                const before = llmMessages.length
                let summary = historySummary
                if (this.enhancements?.summarize !== undefined) {
                  try {
                    const next = (await this.enhancements.summarize(sessionId, prepared.dropped)).trim()
                    if (next.length > 0) summary = next.slice(0, 2_000)
                  } catch (error) {
                    console.warn('[wexora-server] 回合内自动压缩失败，保留旧摘要：', error)
                  }
                }
                historySummary = summary
                llmMessages.splice(
                  0,
                  llmMessages.length,
                  ...(summary.length > 0 ? [{ role: 'system', content: `# 历史摘要\n${summary}` }] : []),
                  ...prepared.kept,
                )
                this.emit(record, 'session/compact', {
                  turn,
                  step,
                  before,
                  after: prepared.kept.length,
                  dropped: prepared.dropped.length,
                  summaryChars: summary.length,
                  automatic: true,
                })
              }
            }
          }

          const chunkSeqs: number[] = []
          const byIndex = new Map<number, AssistantBlock>()
          // P1-11：本步实际服务的模型（回退链可能切到备用模型）。
          let stepModel:
            | { provider: string; model: string; fallbackFrom?: string; reason?: string }
            | undefined

          // 流式工具执行：tool-call 块一结束就开始跑，不等整条 assistant
          // 消息生成完。结果先缓存，等 assistant/message 发出后按调用顺序
          // 回灌，保证 llmMessages 的 tool_call_id 顺序与 tool_calls 一致。
          const early = new Map<string, Promise<ToolExecResult>>()
          let writeChain: Promise<unknown> = Promise.resolve()
          // P1-8：读 / 网络 / meta 类工具的并发闸门。流式执行会绕过 mapLimit，
          // 所以这里再拦一次。
          const readSemaphore = createSemaphore(MAX_PARALLEL_TOOLS)
          const executeTool = async (call: ToolCall, callEvent: SessionEvent): Promise<ToolExecResult> => {
            if (controller.signal.aborted) {
              return { call, callEvent, toolContent: '工具已取消', isError: true }
            }
            // 熔断：冷却期内直接拒绝，避免模型反复撞同一堵墙。
            if (isCircuitOpen(call.name, sessionId)) {
              return {
                call,
                callEvent,
                toolContent: `工具「${call.name}」连续失败，已触发熔断；请稍后再试或换一种方式。`,
                isError: true,
              }
            }
            let toolContent = ''
            let isError = false
            let image: { data: string; mimeType: string } | undefined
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
                  image = result.image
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
            recordToolOutcome(call.name, isError, lastCode, sessionId)
            toolContent = redactSecrets(
              isError
                ? `${toolContent}\n（工具执行失败；请检查参数或换一种方式，不要重复同样的调用。）`
                : toolContent,
            )
            return { call, callEvent, toolContent, isError, ...(image === undefined ? {} : { image }) }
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
              // P1-8：读 / 网络 / meta 走并发闸门。
              promise = (async () => {
                const release = await readSemaphore.acquire()
                try {
                  return await executeTool(call, callEvent)
                } finally {
                  release()
                }
              })()
            }
            early.set(call.id, promise)
            return promise
          }

          const modelStartedAt = Date.now()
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
            try {
            for await (const chunk of this.executor.chatStream({
              provider: routed.provider,
              model: routed.model,
              // 每步都带完整上下文（含上一轮的 tool-call / tool 结果），
              // 否则模型看不到工具返回，无法决定下一步。
              messages: [...(system.length > 0 ? [{ role: 'system', content: system }] : []), ...llmMessages],
              signal: controller.signal,
              ...(tools.length > 0 ? { tools } : {}),
              ...(routed.reasoningEffort === undefined ? {} : { reasoningEffort: routed.reasoningEffort }),
              ...(this.thinkingBudget() === undefined ? {} : { thinkingBudget: this.thinkingBudget() }),
              // P1-5：Responses 协议用会话 id 作为缓存键，同一会话复用前缀缓存。
              cacheKey: sessionId,
              jsonMode: isJsonMode(sessionId),
            })) {
              if (chunk.type === 'usage') {
                const usage = chunk.usage as Record<string, unknown>
                const output =
                  usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.completionTokens
                if (typeof output === 'number' && Number.isFinite(output)) {
                  turnTokens += output
                  record.turnTokens = (record.turnTokens ?? 0) + output
                  record.totalTokens = (record.totalTokens ?? 0) + output
                }
                // 附带成本估算（未收录模型为 0）；UI / 审计可读 usage.cost。
                const costEstimate = estimateCost(routed.provider, routed.model, usage)
                const cost = costEstimate.total
                chunk.usage = { ...usage, cost: costEstimate }
                if (Number.isFinite(cost)) {
                  turnCost += cost
                  record.totalCost = (record.totalCost ?? 0) + cost
                }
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
              if (chunk.type === 'model') {
                // P1-11：只记录，不作为 assistant/chunk 转发（前端 BlockAssembler
                // 不认识这个类型）。实际模型随 assistant/message 的 source 落库。
                stepModel = {
                  provider: chunk.provider,
                  model: chunk.model,
                  ...(chunk.fallbackFrom === undefined ? {} : { fallbackFrom: chunk.fallbackFrom }),
                  ...(chunk.reason === undefined ? {} : { reason: chunk.reason }),
                }
                continue
              }
              const event = this.emit(record, 'assistant/chunk', { turn, step, chunk })
              chunkSeqs.push(event.seq)
              applyChunk(byIndex, chunk)
              // 流式执行：tool-call 块结束即启动，不等整条 assistant 消息。
              if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
                startTool(chunk.block)
              }
            }
            } catch (error) {
              // P1-23：流式抛错时保留已收到的正文（不带 tool_calls，避免半截
              // 调用让上游报协议错误），再交给外层 catch 收束回合。
              const partialText = [...byIndex.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, block]) => (block.type === 'text' ? block.text : ''))
                .join('')
              if (partialText.trim().length > 0) {
                llmMessages.push({ role: 'assistant', turn, content: partialText })
              }
              throw error
            }
          }
          modelMs += Date.now() - modelStartedAt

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
              stepModel ?? { provider: routed.provider, model: routed.model },
            )
            record.messages.push({ role: 'assistant', content: blocks.map(blockText).join(''), time: Date.now() })
            this.emit(record, 'assistant/message', { turn, step, message: failureMessage }, { surfaceOp: 'append', sourceEventSeqs: chunkSeqs })
            this.emit(record, 'step/end', { turn, step })
            break
          }

          const assistantText = blocks.map(blockText).join('')
          // 转录里保留 reasoning（供前端展示思考），但回写给 LLM 的上下文只带
          // 正文：思考内容是模型内部产物，回灌既浪费 token 又容易泄露/干扰。
          const contextText = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('')
          const toolCalls = blocks.filter((block): block is Extract<AssistantBlock, { type: 'tool-call' }> => block.type === 'tool-call')
          // 只要这一步有工具调用，就说明模型还在推进，清掉计划提醒计数。
          // 停滞检测挪到工具结果回来之后（见下方），因为只有结果才能判断
          // 是不是真的原地打转。
          if (toolCalls.length > 0) planNudges = 0
          // 模型经常「只丢工具调用、不写正文」，用户会看到一片空白。这里给
          // UI 补一条进度提示（只进 assistant/message 事件，不进 record.messages
          // / llmMessages，避免污染模型上下文和转录）。
          const displayBlocks: AssistantBlock[] =
            assistantText.trim().length === 0 && toolCalls.length > 0
              ? [
                  {
                    type: 'text',
                    text: `（正在执行：${toolCalls.map((call) => call.name).join('、')}…）`,
                  },
                  ...blocks,
                ]
              : blocks
          const message = createAssistantMessage(
            // 工具调用的入参在转录 / 事件 / 历史里都脱敏；执行仍用 blocks 原始值。
            displayBlocks.map((block) =>
              block.type === 'tool-call'
                ? { ...block, arguments: redactSecrets(block.arguments) }
                : block,
            ),
            stepModel ?? { provider: selection.provider, model: selection.model },
          )
          // 空回复保护：模型偶尔返回空内容且没有工具调用（上游截断 / 长连接
          // 抖动）。直接收束会让用户看到「什么都没发生」。先带一句提示重试
          // 一次；仍然为空才落一条可见的兜底消息，保证回合不会静默结束。
          // 模型这一步有实际产出（正文或工具调用）时，重置空回复重试标记：
          // 之前只在回合开头置一次，导致后续步骤再空回复不再重试。
          if (assistantText.trim().length > 0 || toolCalls.length > 0) emptyRetried = false
          if (assistantText.trim().length === 0 && toolCalls.length === 0 && !maxTokens) {
            if (!emptyRetried) {
              emptyRetried = true
              llmMessages.push({
                role: 'user',
                turn,
                content: '上一次回复为空。请直接给出最终答复，或调用工具继续完成任务。',
              })
              this.emit(record, 'step/end', { turn, step })
              continue
            }
            const fallback = '（模型没有返回内容。请重试，或补充更多要求。）'
            record.messages.push({ role: 'assistant', content: fallback, time: Date.now() })
            this.emit(
              record,
              'assistant/message',
              {
                turn,
                step,
                message: createAssistantMessage([textBlock(fallback)], {
                  provider: routed.provider,
                  model: routed.model,
                }),
              },
              { surfaceOp: 'append' },
            )
            this.emit(record, 'step/end', { turn, step })
            break
          }
          record.messages.push({ role: 'assistant', content: assistantText, time: Date.now() })
          this.emit(record, 'assistant/message', { turn, step, message }, { surfaceOp: 'append', sourceEventSeqs: chunkSeqs })
          if (toolCalls.length > 0) {
            // assistant 轮：把 tool_calls 一并进上下文（OpenAI 协议形状）。
            // P1-3：开了「保留推理链」时把 reasoning 一并回灌；Anthropic 还需要
            // 签名，签名缺失时只回正文（thinking 块缺签名会被上游拒绝）。
            const reasoningBlock = blocks.find(
              (block): block is Extract<AssistantBlock, { type: 'reasoning' }> => block.type === 'reasoning',
            )
            const keepReasoning = this.keepReasoning() && reasoningBlock !== undefined
            llmMessages.push({
              role: 'assistant',
              turn,
              content: contextText,
              ...(keepReasoning && reasoningBlock !== undefined
                ? {
                    reasoning: reasoningBlock.text,
                    ...(reasoningBlock.signature === undefined ? {} : { reasoningSignature: reasoningBlock.signature }),
                  }
                : {}),
              tool_calls: toolCalls.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: redactSecrets(call.arguments) },
              })),
            })
          } else {
            const reasoningBlock = blocks.find(
              (block): block is Extract<AssistantBlock, { type: 'reasoning' }> => block.type === 'reasoning',
            )
            const keepReasoning = this.keepReasoning() && reasoningBlock !== undefined
            llmMessages.push({
              role: 'assistant',
              turn,
              content: contextText,
              ...(keepReasoning && reasoningBlock !== undefined
                ? {
                    reasoning: reasoningBlock.text,
                    ...(reasoningBlock.signature === undefined ? {} : { reasoningSignature: reasoningBlock.signature }),
                  }
                : {}),
            })
          }
          // 流式执行已经启动的 tool-call 直接复用；没启动的（例如流里没收到
          // block-end）在这里补启动。读 / 网络 / meta 最多 4 个并行，
          // write / exec 由 startTool 内部串行。
          const toolStartedAt = Date.now()
          const toolResults = await mapLimit(toolCalls, MAX_PARALLEL_TOOLS, startTool)
          toolMs += Date.now() - toolStartedAt
          if (toolCalls.length > 0) hadTools = true
          for (const result of toolResults) {
            const resultMessage = createToolResultMessage(result.call.id, [textBlock(result.toolContent)], result.isError)
            record.messages.push({ role: 'tool', content: result.toolContent, time: Date.now() })
            // tool 结果进上下文（下一步的模型要看到它）；超长结果裁剪后回灌，
            // UI / 事件仍保留完整内容。
            llmMessages.push({
              role: 'tool',
              turn,
              tool_call_id: result.call.id,
              content: trimToolResult(result.toolContent),
            })
            // 图片工具（view_image）：tool 结果本身只带文本，图片作为紧随其后的
            // user 消息回灌；OpenAI / Anthropic / Ollama 都能把 user 图片块送给模型。
            if (result.image !== undefined) {
              llmMessages.push({
                role: 'user',
                turn,
                content: '（图片已读取，见本消息的图像块）',
                images: [result.image],
              })
            }
            this.emit(record, 'tool/result', {
              turn,
              step,
              message: resultMessage,
              ...(result.isError ? { error: { name: 'ToolError', code: 'TOOL_FAILED' } } : {}),
            }, { surfaceOp: 'append', sourceEventSeqs: [result.callEvent.seq] })
          }
          this.persistSoon()

          if (controller.signal.aborted) {
            // 工具在中途遇取消：直接收束，没必要再发一次必然中止的请求。
            turnFailure = { kind: 'aborted' }
            this.emit(record, 'step/end', { turn, step })
            break
          }

          this.emit(record, 'step/end', { turn, step })

          // 停滞保护（结果感知）：工具名 + 参数 + 结果都完全一样才算原地打转。
          // 15 次时给一次可见提示并注入「换方法」的指令（不停）；60 次仍完全
          // 相同才判定真死循环并收束，避免无限烧 token。
          if (toolResults.length > 0) {
            const toolSignature = toolCalls
              .map(
                (call) =>
                  `${call.name}:${typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments)}`,
              )
              .join('|')
            const resultSignature = toolResults
              .map((result) => `${result.call.id}:${result.isError ? 'E' : 'O'}:${result.toolContent.slice(0, 500)}`)
              .join('|')
            const combined = `${toolSignature}#${resultSignature}`
            if (combined === lastToolResultSignature) stagnantSteps += 1
            else {
              lastToolResultSignature = combined
              stagnantSteps = 0
            }
            if (stagnantSteps === 15) {
              const notice = '（检测到连续重复调用同一工具且结果完全相同，请换一种方法或参数继续推进任务，不要原地打转。）'
              record.messages.push({ role: 'assistant', content: notice, time: Date.now() })
              this.emit(
                record,
                'assistant/message',
                {
                  turn,
                  step,
                  message: createAssistantMessage([textBlock(notice)], {
                    provider: routed.provider,
                    model: routed.model,
                  }),
                },
                { surfaceOp: 'append' },
              )
              llmMessages.push({
                role: 'user',
                turn,
                content: '你已连续多次以相同参数调用同一工具且得到相同结果。请立即改用不同的方法、参数或工具继续推进任务，不要重复无效调用。',
              })
              this.persistSoon()
            } else if (stagnantSteps >= 60) {
              const notice = `（连续 ${stagnantSteps} 步重复完全相同的工具调用与结果，已停止以避免无限循环。请调整方案后再试。）`
              record.messages.push({ role: 'assistant', content: notice, time: Date.now() })
              this.emit(
                record,
                'assistant/message',
                {
                  turn,
                  step,
                  message: createAssistantMessage([textBlock(notice)], {
                    provider: routed.provider,
                    model: routed.model,
                  }),
                },
                { surfaceOp: 'append' },
              )
              break
            }
          }

          // P1-25：只在模型还在调用工具时开启下一个输出窗口。之前这个检查在
          // 「无工具调用 → 最终答复」之前，长最终答复会被多余地续跑一次。
          if (toolCalls.length > 0 && turnTokens - budgetWindowStart > MAX_TURN_TOKENS && turnFailure === undefined) {
            // 单个输出窗口用完：自动开启下一个窗口继续，不结束任务。
            budgetWindowStart = turnTokens
            maxTokens = false
            llmMessages.push({
              role: 'user',
              turn,
              content:
                '本轮输出预算已用尽。请从停下的地方继续，不要重复已输出的内容；如果任务已完成，请给出最终答复。',
            })
            this.persistSoon()
            continue
          }

          // 断点续传：模型单次输出被 max-tokens 截断时，自动追加「继续」再跑一步。
          // 续写不改变回合语义（turn/end 仍是 completed），用户不需要手动发「继续」。
          if (maxTokens && turnFailure === undefined) {
            maxTokens = false
            llmMessages.push({
              role: 'user',
              turn,
              content:
                '上一次输出被长度上限截断。请从停下的地方继续，不要重复已输出的内容；如果任务已完成，请给出最终答复。',
            })
            this.persistSoon()
            continue
          }
          // P1-10：回合级预算护栏。超限时暂停并给出可见提示，而不是无限烧钱。
          if (
            (record.budgetTokens !== undefined && record.budgetTokens > 0 && turnTokens >= record.budgetTokens) ||
            (record.budgetCost !== undefined && record.budgetCost > 0 && turnCost >= record.budgetCost)
          ) {
            const reason =
              record.budgetTokens !== undefined && record.budgetTokens > 0 && turnTokens >= record.budgetTokens
                ? `输出 token 已达预算 ${record.budgetTokens}`
                : `成本已达预算 $${record.budgetCost?.toFixed(4)}`
            this.emit(
              record,
              'assistant/chunk',
              {
                turn,
                step,
                chunk: {
                  type: 'text-delta',
                  index: 0,
                  text: `\n\n（${reason}，已暂停本轮。可回复「继续」并提高预算，或结束本轮。）`,
                },
              },
              { surfaceOp: 'append' },
            )
            break
          }
          if (toolCalls.length === 0) {
            // 计划未做完 → 自动续跑，不等用户手动回复「继续」。
            // 没有步数上限：只要模型还在调用工具，就会一直跑到计划做完。
            // nudgedForPlan 只防止「模型说做完了但清单没更新」时无限空转。
            if (turnFailure === undefined && planNudges < 3) {
              // 计划提案与任务清单（todo_write）任一有未完成项就续跑。
              const stopped = this.enhancements?.planStopped?.(sessionId)
              const todo = this.enhancements?.todoOpen?.(sessionId)
              const planOpen = stopped?.openSteps ?? 0
              const todoOpen = (todo?.pending ?? 0) + (todo?.inProgress ?? 0)
              if (planOpen > 0 || todoOpen > 0) {
                const focus = stopped?.focusStep ?? todo?.focus
                const remaining = Math.max(planOpen, todoOpen)
                const remainingItems = todo?.items ?? []
                planNudges += 1
                llmMessages.push({
                  role: 'user',
                  turn,
                  content:
                    `任务清单里还有 ${remaining} 项没有完成`
                    + (focus === undefined ? '' : `（下一步：${focus}）`)
                    + (remainingItems.length > 0
                      ? `\n未完成项：\n${remainingItems.map((item) => `- ${item}`).join('\n')}`
                      : '')
                    + '\n请继续执行，不要停在半路；全部完成后给出最终答复。'
                    + (planNudges > 1
                      ? `\n（这是第 ${planNudges} 次提醒：请立即调用工具继续，不要只输出文字。）`
                      : ''),
                })
                this.persistSoon()
                continue
              }
            }
            answeredWithoutTools = true
            break
          }
          this.persistSoon()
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
          // 图片块只在本轮上下文里用；落库时去掉 base64，避免会话文件被
          // 8MB 级别的图片撑爆（下一轮模型已经“看过”这张图，不需要再带）。
          record.llmMessages = prepareHistory(
            stored.map((message) =>
              message.images === undefined ? message : { ...message, images: undefined },
            ),
          ).kept
        } else {
          // P1-23：失败 / 中止的回合也要落库，否则用户回复「继续」时模型
          // 不知道刚才在做什么。去掉半截 tool_calls 与孤儿 tool 结果，
          // 避免上游协议错误。
          record.llmMessages = prepareHistory(
            sanitizeFailedHistory(llmMessages).map((message) =>
              message.images === undefined ? message : { ...message, images: undefined },
            ),
          ).kept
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
        // 回合正常结束（模型给了最终答复）时，把已批准计划里剩下的条目补成
        // completed：计划清单只是辅助，不能让残留的 pending 条目把会话钉在
        // stopped 终态里反复「继续」。被中断（取消 / 预算 / 超长）的回合不动。
        // P0-9：只有本回合真的调用过工具才算「执行过任务」；模型只是回答了一个
        // 旁支问题（比如问天气）时不能把计划补完。
        if (turnFailure === undefined && answeredWithoutTools && hadTools) {
          try {
            this.enhancements?.completePlan?.(sessionId)
          } catch {
            /* 计划服务不可用时忽略 */
          }
        }
        // P1-6：回合成功但计划没做完 → `stopped` 终态（不是 failed）。
        // 停止条 / 继续按钮由前端读 `record.stopped` 与 `plan/stop` 事件。
        if (turnFailure === undefined && !maxTokens) {
          const stopped = this.enhancements?.planStopped?.(sessionId)
          if (stopped !== undefined && stopped.openSteps > 0) {
            record.stopped = { turn, ...stopped }
            this.emit(record, 'plan/stop', { turn, ...stopped })
          } else {
            record.stopped = undefined
          }
        }
        // 立刻翻 running：cancel 与本回合收尾竞态时，避免再补一条 turn/end。
        record.running = false
        record.state = record.stopped !== undefined ? 'stopped' : turnFailure?.kind === 'error' ? 'error' : 'idle'
        recordTurn({
          sessionId,
          provider: routed.provider,
          model: routed.model,
          durationMs: Date.now() - turnStartedAt,
          tokens: turnTokens,
          error: turnFailure?.kind === 'error',
        })
        // P2-9：分段耗时落库，供慢回合诊断 / 火焰图读。
        record.turnTiming = {
          modelMs,
          toolMs,
          totalMs: Date.now() - turnStartedAt,
          steps: stepCount,
        }
        // P2-7：回合收尾更新任务中心。
        this.taskCenter?.upsert({
          id: `turn:${sessionId}:${turn}`,
          kind: 'turn',
          refId: sessionId,
          sessionId,
          title: content.slice(0, 60) || `回合 ${turn}`,
          status: turnFailure === undefined ? 'completed' : 'failed',
          ...(turnFailure?.kind === 'error' ? { error: turnFailure.message ?? 'turn failed' } : {}),
        })
        this.persistNow()
        // bot 回合收尾：first-run 清除 / MEMORY 写保护（P0）。
        if (turnFailure === undefined) {
          try {
            this.enhancements?.onTurnEnd?.(sessionId)
          } catch (error) {
            console.warn('[wexora-server] bot 回合收尾回调失败：', error)
          }
        }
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
        // P1-23：流式抛错时走不到回合收尾，这里补落上下文，让用户回复
        // 「继续」时模型知道刚才在做什么。
        if (turnContext !== undefined) {
          record.llmMessages = prepareHistory(
            sanitizeFailedHistory(turnContext).map((message) =>
              message.images === undefined ? message : { ...message, images: undefined },
            ),
          ).kept
        }
        this.persistNow()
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
        // P1-5：队列项收尾 + 派发下一条。失败 / 中止会暂停队列，等用户
        // 显式「继续执行」，避免把错误一路排队下去。
        const activeItem = this.activeQueueItem.get(sessionId)
        if (activeItem !== undefined) {
          this.activeQueueItem.delete(sessionId)
          if (turnFailure === undefined) {
            this.queue.complete(sessionId, activeItem)
          } else {
            this.queue.fail(sessionId, activeItem, turnFailure.kind === 'aborted' ? 'aborted' : 'turn-failed')
            this.queue.pause(sessionId, 'turn-failed')
          }
        }
        this.dispatchQueue(sessionId)
        // 队列项完成 / 失败后同步给客户端（QueueDock 只认 session/queue 帧）。
        this.publishQueue(sessionId)
        // 这一轮结束后把会话顶到工作区最前（框架侧栏按最近活跃倒序）。
        this.attach?.(record.workspaceId, sessionId)
        this.persist()
        eventBus.publishHost('host/session-status', { type: 'host/session-status', sessionId, running: false })
      }
    }

    // P0-2：steer 必须在排队之前打断在途回合。之前 abort 写在 run() 里，
    // 而 run() 排在 this.locks 之后——执行时上一回合的 controller 已被 finally
    // 删除，abort 永远打空，框架的「插话」静默降级成排队。
    if (mode === 'steer') {
      const inFlight = this.running.get(sessionId)
      if (inFlight !== undefined) inFlight.abort()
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
export const SYSTEM_PROMPT_VERSION = 'wexora-2026.12.22.1'

/**
 * 同一步里最多并行执行多少个工具（读 / 网络 / meta）。
 *
 * P1-8：可配置。默认 4；`WEXORA_MAX_PARALLEL_TOOLS` 调到 1–16。
 * IO 密集任务（批量 web_fetch / search）提高上限能明显缩短墙钟时间，
 * 写 / 执行类工具仍然串行（见 startTool 的写链）。
 */
const MAX_PARALLEL_TOOLS = (() => {
  const raw = Number(process.env.WEXORA_MAX_PARALLEL_TOOLS)
  if (!Number.isFinite(raw) || raw < 1) return 4
  return Math.min(16, Math.floor(raw))
})()

/**
 * 单个输出窗口的 token 大小；超过后自动开启下一个窗口继续。
 *
 * 这里不是任务步数上限：窗口用完只会追加一条续写提示，循环继续，直到
 * 模型不再请求工具、用户取消或用户显式预算触发。
 */
const MAX_TURN_TOKENS = Number(process.env.WEXORA_MAX_TURN_TOKENS ?? 32_000)

/**
 * 回合硬上限（P0-10）：步数 / 墙钟时间。之前为了「长任务不被中途打断」
 * 移除了步数上限，但参数变化的重复调用可以无限跑下去。默认 500 步 /
 * 30 分钟，到顶后给出可见提示并收束，用户回复「继续」接着做。
 */
const MAX_TURN_STEPS = (() => {
  const raw = Number(process.env.WEXORA_MAX_TURN_STEPS)
  if (!Number.isFinite(raw) || raw < 1) return 500
  return Math.min(2_000, Math.floor(raw))
})()

const MAX_TURN_MS = (() => {
  const raw = Number(process.env.WEXORA_MAX_TURN_MS)
  if (!Number.isFinite(raw) || raw <= 0) return 30 * 60_000
  return Math.min(6 * 60 * 60_000, Math.floor(raw))
})()

/** 回灌模型上下文时，单条工具结果的字符上限（UI / 事件仍保留完整结果）。 */
const MAX_TOOL_RESULT_CHARS = 24_000

function trimToolResult(content: string): string {
  if (content.length <= MAX_TOOL_RESULT_CHARS) return content
  // P2-30：之前只写「已截断」，模型不知道该怎么拿剩下的内容。给出续读提示。
  return (
    `${content.slice(0, MAX_TOOL_RESULT_CHARS)}\n` +
    `…（工具结果已截断，共 ${content.length} 字符，只回灌前 ${MAX_TOOL_RESULT_CHARS} 字符。` +
    '需要剩余内容请用 read_file 的 start_line / offset 续读，或缩小查询范围。）'
  )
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

/**
 * 计数信号量（P1-8）。
 *
 * 流式工具执行会在 tool-call 块结束时立刻启动，不等整条 assistant 消息生成完；
 * 那条路径不经过 `mapLimit`，所以并行上限必须在这里再拦一次。
 */
function createSemaphore(limit: number): { acquire(): Promise<() => void> } {
  const max = Math.max(1, limit)
  let active = 0
  const waiters: Array<() => void> = []
  const release = (): void => {
    active -= 1
    const next = waiters.shift()
    if (next !== undefined) next()
  }
  return {
    async acquire(): Promise<() => void> {
      if (active < max) {
        active += 1
        return release
      }
      await new Promise<void>((resolve) => waiters.push(resolve))
      active += 1
      return release
    },
  }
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
/**
 * 清理失败 / 中止回合的上下文（P1-23）。
 *
 * 半截的 assistant tool_calls 没有对应 tool 结果，或 tool 结果找不到对应
 * 调用，都会让上游报协议错误。这里只保留「调用与结果成对」的部分，
 * 其余正文 / 用户消息原样保留。
 */
function sanitizeFailedHistory(messages: readonly LlmMessage[]): LlmMessage[] {
  const resultIds = new Set<string>()
  for (const message of messages) {
    if (message.role === 'tool' && message.tool_call_id !== undefined) resultIds.add(message.tool_call_id)
  }
  const callIds = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant' && message.tool_calls !== undefined) {
      for (const call of message.tool_calls) callIds.add(call.id)
    }
  }
  const out: LlmMessage[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      if (message.tool_call_id !== undefined && !callIds.has(message.tool_call_id)) continue
      out.push(message)
      continue
    }
    if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) {
      const calls = message.tool_calls!.filter((call) => resultIds.has(call.id))
      if (calls.length === 0) continue
      out.push({ ...message, tool_calls: calls })
      continue
    }
    out.push(message)
  }
  return out
}

function prepareHistory(
  previous: LlmMessage[] | undefined,
  options?: { maxTokens?: number; excludedTurns?: readonly number[]; focus?: string },
): {
  kept: LlmMessage[]
  dropped: LlmMessage[]
} {
  if (previous === undefined || previous.length === 0) return { kept: [], dropped: [] }
  const dropped: LlmMessage[] = []
  // P1-3：先按回合排除。被排除的轮次不进上下文，也不进摘要（用户明确
  // 说「不要再带给模型」），但聊天记录 / 事件流原样保留。
  const excluded = new Set(options?.excludedTurns ?? [])
  let recent =
    excluded.size === 0
      ? [...previous]
      : previous.filter((message) => message.turn === undefined || !excluded.has(message.turn))
  if (recent.length > MAX_HISTORY_MESSAGES) {
    dropped.push(...recent.slice(0, recent.length - MAX_HISTORY_MESSAGES))
    recent = recent.slice(-MAX_HISTORY_MESSAGES)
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
  // P1-1：按模型上下文窗口的 token 预算再收一次。字符预算只是安全网，
  // 真正决定「能不能塞进窗口」的是 token 估算。
  if (options?.maxTokens !== undefined) {
    let tokens = estimateMessages(recent)
    while (tokens > options.maxTokens && recent.length > 2) {
      const removed = recent[0] as LlmMessage
      recent = recent.slice(1)
      dropped.push(removed)
      tokens -= estimateMessage(removed)
    }
  }
  while (recent.length > 0 && recent[0]?.role === 'tool') {
    dropped.push(recent[0] as LlmMessage)
    recent = recent.slice(1)
  }
  // P1-7：相关性保留。上面的裁剪是「从旧往新丢」，但旧消息里可能恰好有
  // 本轮要用的事实（比如三小时前定下的接口约定）。这里在预算允许时，
  // 把与本轮问题最相关的**完整轮次**加回来。
  //
  // 只加回「整轮都在 dropped 里」的轮次：部分被裁的轮次重新插回会破坏
  // tool_call / tool_result 的配对，上游会直接 400。
  const focus = options?.focus?.trim()
  if (focus !== undefined && focus.length > 0 && dropped.length > 0 && options?.maxTokens !== undefined) {
    const terms = relevanceTerms(focus)
    if (terms.length > 0) {
      const droppedSet = new Set(dropped)
      const allByTurn = new Map<number, LlmMessage[]>()
      for (const message of previous) {
        if (message.turn === undefined) continue
        const list = allByTurn.get(message.turn) ?? []
        list.push(message)
        allByTurn.set(message.turn, list)
      }
      const candidates: Array<{ turn: number; messages: LlmMessage[]; score: number }> = []
      for (const [turn, messages] of allByTurn) {
        if (messages.some((message) => !droppedSet.has(message))) continue
        const score = messages.reduce((sum, message) => sum + relevanceScore(message, terms), 0)
        if (score > 0) candidates.push({ turn, messages, score })
      }
      candidates.sort((a, b) => b.score - a.score)
      let tokens = estimateMessages(recent)
      const readd: LlmMessage[] = []
      for (const candidate of candidates) {
        const size = estimateMessages(candidate.messages)
        if (tokens + size > options.maxTokens) continue
        readd.push(...candidate.messages)
        tokens += size
      }
      if (readd.length > 0) {
        const added = new Set(readd)
        recent = [...recent, ...readd].sort((a, b) => (a.turn ?? 0) - (b.turn ?? 0))
        for (let index = dropped.length - 1; index >= 0; index -= 1) {
          if (added.has(dropped[index] as LlmMessage)) dropped.splice(index, 1)
        }
      }
    }
  }
  return { kept: recent, dropped }
}

/** 本轮问题的检索词：CJK 二元组 + 拉丁词，去停用词。 */
function relevanceTerms(focus: string): string[] {
  const text = focus.toLowerCase()
  const terms = new Set<string>()
  for (const match of text.matchAll(/[a-z0-9_]{3,}/g)) {
    const word = match[0]
    if (STOP_WORDS.has(word)) continue
    terms.add(word)
  }
  for (const match of text.matchAll(/[一-鿿]+/g)) {
    const run = match[0]
    if (run.length === 1) {
      terms.add(run)
      continue
    }
    for (let index = 0; index < run.length - 1; index += 1) terms.add(run.slice(index, index + 2))
  }
  return [...terms].slice(0, 40)
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'have', 'will', 'your', 'you', 'are', 'was', 'not', 'but', 'all', 'can', 'how', 'what', 'when', 'where', 'which', 'there', 'their', 'about', 'into', 'than', 'then', 'them', 'these', 'those', 'please', 'help', 'need', 'want', 'should', 'would', 'could',
])

function relevanceScore(message: LlmMessage, terms: readonly string[]): number {
  const text = `${message.content} ${(message.tool_calls ?? []).map((call) => call.function.arguments).join(' ')}`.toLowerCase()
  let score = 0
  for (const term of terms) {
    if (text.includes(term)) score += 1
  }
  return score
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
    case 'model':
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
