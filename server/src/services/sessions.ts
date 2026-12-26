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
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { SessionSearchIndex, tokenize } from './sessionSearchIndex.js'
import { sessionProjections } from './sessionProjections.js'
import { buildZip } from '../utils/zip.js'
import { tenantLimits, tenantStorageBytes } from './tenant.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { isContextOverflow, parseArguments } from '../llm/executor.js'
import { clearSessionApprovals, isJsonMode, permissionOf, runWithToolSignal, setAgentDepthLookup } from './toolPermissions.js'
import { redactSecrets, redactValue } from '../utils/redact.js'
import { recordToolCall } from './toolStats.js'
import { estimateCost } from '../llm/pricing.js'
import { currentWorktreeTree, diffTrees, isGitRepo, listTurnSnapshots, restoreWorktreeSnapshot } from './git.js'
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
  contextLevel,
  type ContextUsage,
} from './contextBudget.js'
import { toolOutcomeUnknownText } from './errorKinds.js'
import { describeTools } from './toolDescribe.js'
import {
  loadInstructionChain,
  parseInstructionText,
  sha1Hex,
  truncateByEstimateTokens,
  truncateUtf8,
  findInstructionRoot,
  INSTRUCTION_CANDIDATE_NAMES,
  directoriesBetween,
} from './instructionFiles.js'
import { buildRulesPromptBlock, listModularRules, selectActiveRules } from './rules.js'
import { BUILTIN_PROVIDERS } from '../llm/catalog.js'
import { collectRemovedTurns, pickArtifactChanges, type RemovedTurnSummary } from './rollback-preview.js'
import { buildSessionReferenceExcerpt } from './session-reference.js'
import { SessionQueue, type QueueItem } from './sessionQueue.js'
import { buildPrompt, parsePromptFile, type ProjectChannel, type PromptFile } from './promptLayers.js'
import { shrinkForFirstTurn } from './promptBudget.js'
import { buildCapabilityGuidance } from './capabilityGuidance.js'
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
  /** X-8：子智能体角色名（设置后触发精简技能 / 记忆 / bot / 工具描述注入策略）。 */
  subagentRole?: string
  /** X-8：子智能体委派模式。 */
  subagentMode?: 'task' | 'continuable'
  /** X-7：最近一次注入的指令链组合摘要（审计用）。 */
  instructionDigest?: string
  /** X-7：嵌套发现动态收集到的额外指令文件（path → 截断后的文本）。 */
  extraInstructions?: Record<string, string>
  /**
   * C-8：该会话的 agent 嵌套深度（0 = 顶层会话，1 = 第一个子智能体，…）。
   *
   * 旧行为：`toolPermissions.getAgentDepth()` 只读内存 Map，服务端重启 /
   * 会话从磁盘 `load()` 回来后深度归零，`maxAgentDepth` 限制被绕过。这里
   * 把深度随会话落盘，`getAgentDepth` 内存优先、回落到本字段。
   */
  delegationDepth?: number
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
  /** 官方 `tokenUsage` 投影：累计输入/缓存/输出 token（StatsLine 直接消费）。 */
  tokenUsage?: {
    uncachedInputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
  }
  /** 官方 `sessionStats` 投影：累计回合/步数与模型/工具耗时（StatsLine 直接消费）。 */
  sessionStats?: {
    turns: number
    steps: number
    llmMs: number
    toolMs: number
    ttftMs: number
    ttftSteps: number
    decodeMs: number
    decodeTokens: number
  }
  /** 单条 assistant 消息的赞/踩反馈（messageFeedback sidecar，随分片持久化）。 */
  messageFeedback?: MessageFeedbackItem[]
  /** 回合结束但计划未完成（P1-6）。 */
  stopped?: { turn: number; openSteps: number; done: number; total: number; focusStep?: string }
  /** 会话备注（P1-7）：走 user 通道，不提升权限。 */
  sessionNote?: string
  /** P1-8：允许写入的目录（子智能体能力交集）。 */
  writeScope?: string[]
  /** P2-9 / U-5：最近一回合的分段耗时（ms）与成本（USD）。 */
  turnTiming?: { modelMs: number; toolMs: number; totalMs: number; steps: number; costUsd?: number; turn?: number }
  /** U-5：按 turn 号保留最近 50 轮的耗时/成本，过程组显示各轮自己的指标而不串到最新一轮。 */
  turnTimings?: Record<
    string,
    { modelMs: number; toolMs: number; totalMs: number; steps: number; costUsd: number; turn: number }
  >
  /** P2-2：绑定的提示词包 id（已发布版本）。 */
  promptPackId?: string
}

const MAX_FEEDBACK_NOTE_BYTES = 16_384

type MessageFeedbackError =
  | { code: 'session-not-found'; sessionId: string }
  | { code: 'target-not-found'; sessionId: string; messageId: string }
  | { code: 'version-conflict'; current: MessageFeedbackItem | null }
  | { code: 'note-blank' }
  | { code: 'note-too-large'; maxBytes: number; actualBytes: number }

type MessageFeedbackResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: MessageFeedbackError }

export interface MessageFeedbackItem {
  messageId: string
  rating: 'positive' | 'negative'
  note?: string
  version: string
  createdAt: number
  updatedAt: number
}

/** 对齐客户端 `imageAttachmentRefSchema` 的持久图片引用。 */
export interface ImageAttachmentRef {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
  name?: string
}

type UserContentBlock = AssistantBlock | { type: 'image'; attachment: ImageAttachmentRef }

export interface SessionCheckpoint {
  id: string
  createdAt: number
  turn: number
  messagesLength: number
  seq: number
  llmMessages: LlmMessage[]
  historySummary?: string
  /** X-11：本条 checkpoint 序列化字节（按 JS 字符串长度计，预算保守口径）。 */
  bytes?: number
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
  (input: {
    sessionId: string
    text: string
    provider: string
    model: string
    maxOutputTokens?: number
    timeoutMs?: number
    purpose?: string
  }): Promise<string | undefined>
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
  /** 工具结构化原始输出（run_command 的 exit_code/stdout、web_search 的 results 等）。 */
  output?: unknown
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
  /** C-4：中止 / 失败回合留下的半截正文锚点（持久化与 prepareHistory 原样保留）。 */
  interrupted?: boolean
  /** X-6：产生该消息的工具循环步号（内部字段，executor 发送上游前剥掉）。 */
  step?: number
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
  memoryPrompt?: (
    sessionId: string,
    text: string,
    workspaceId?: string,
    opts?: { budgetTokens?: number; globalOnly?: boolean },
  ) => string
  /** bot 身份 / 记忆注入（P0）：返回空串表示该会话不是 bot 会话。 */
  botPrompt?: (sessionId: string) => string
  /** 回合成功结束后调用（first-run / 记忆写保护用）。 */
  onTurnEnd?: (sessionId: string) => void
  /** 取会话绑定的 Agent 预设正文。 */
  agentPreset: (sessionId: string) => string | undefined
  /**
   * L-3：解析 `(provider, model)` 的上下文窗口。
   *
   * 此前 `sessions.ts` 三处直接查 `BUILTIN_PROVIDERS`：用户在设置页给某个
   * 模型填的 `contextWindow` 完全不生效 —— 长上下文模型被过早摘要，
   * 32K 模型则被允许喂 102K 历史后必然撞上游 400。返回 undefined 表示
   * 没有显式配置，调用方回退到内置目录。
   */
  modelWindow?: (provider: string, model: string) => number | undefined
  /**
   * L-2：解析 `(provider, model)` 的单次输出上限。
   *
   * 解析顺序：会话/预设显式值 → 用户登记的 `modelOverrides` / 模型条目 →
   * `profile.defaultMaxTokens` → 内置目录 `CatalogModel.maxTokens`。
   * 返回 undefined 表示不限制（不传该字段，由上游默认值决定）。
   */
  maxOutputTokens?: (provider: string, model: string) => number | undefined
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
  /** A-1：回合收尾一次性累加本回合 token 到当前目标预算。 */
  goalTokens?: (sessionId: string, tokens: number) => void
  /** A-1：已预留的目标轮次未真正进入回合时归还轮次号。 */
  goalRoundRollback?: (sessionId: string) => void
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
  /** P2-36 / A1：回合开始前打 git 工作区快照（工作区是 git 仓库时；传入回合号以按回合保留多 ref）。 */
  turnCheckpoint?: (sessionId: string, turn?: number) => void | Promise<unknown>
  /**
   * 回合正常结束（模型给出最终答复）时，把已批准计划里剩下的条目补成 completed。
   * 计划清单只是辅助，不能让残留的 pending 条目把会话钉在 stopped 终态里反复「继续」。
   */
  completePlan?: (sessionId: string) => void
  /** 计划处于逐步审阅执行模式：模型汇报本步后允许直接结束本轮，不做「还有 N 项未完成」自动 nudge。 */
  planYieldTurn?: (sessionId: string) => boolean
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

function createUserMessage(content: UserContentBlock[], source: Record<string, unknown>): Record<string, unknown> {
  return { id: newMessageId(), role: 'user', content, source }
}

/** B1：待注入插话缓冲项。`messageId` 必须与持久 `user/message.id` 一致，供客户端无缝退役待注入气泡。 */
interface PendingSteerItem {
  queueId: string
  messageId: string
  text: string
  blocks: UserContentBlock[]
  images: Array<{ data: string; mimeType: string }>
  attachments?: QueueItem['attachments']
  model?: QueueItem['model']
  createdAt: number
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
  /**
   * B1：已受理、等待当前回合安全工具边界注入的插话（按会话 FIFO）。
   * 只活在内存里；回合异常收尾时未注入项会转回 `SessionQueue` 持久队列。
   */
  private readonly pendingSteers = new Map<string, PendingSteerItem[]>()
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
    // C-8：给 `toolPermissions.getAgentDepth()` 提供持久深度回落。
    // 内存 Map 里的值可能因重启而丢失，会话记录里的 `delegationDepth` 不会。
    setAgentDepthLookup((sessionId) => this.depthOf(sessionId))
    // C-6：重启恢复。`SessionQueue.load()` 已把上次进程留下的 `starting` 收束回
    // `pending`（语义与 `repairRunning()` 对齐），这里做两件收尾：
    //   1. 对每个被收束的项补发 `session/queue-requeued` 事件（客户端据此知道
    //      这条消息是「重新排队」而不是被重复投递）；
    //   2. 对所有有 pending 项的会话补一次派发，否则重启后的队列要等用户再发
    //      一条消息触发回合收尾才会被领走。
    this.recoverQueue()
  }

  /**
   * C-6：启动时的队列恢复。`starting` 的定义是「已 claim、回合未结束」，进程被
   * 强杀时正好停在这个状态；重启后没有任何东西会把它推下去，因此 `SessionQueue`
   * 在 `load()` 里把它归一为 `pending`，这里补事件 + 重新派发。
   */
  private recoverQueue(): void {
    const requeued = this.queue.takeRequeued()
    for (const item of requeued) {
      const record = this.records.find((row) => row.sessionId === item.sessionId)
      if (record === undefined) continue
      this.append(record, 'session/queue-requeued', { itemId: item.id, requestId: item.requestId })
      this.dirty.add(item.sessionId)
    }
    if (requeued.length > 0) this.persist()
    // G-7：启动时按 updatedAt 增量同步全文倒排索引（冷启动建索引，热启动只重算变化会话）。
    try {
      this.rebuildSearchIndex()
    } catch (error) {
      console.warn('[wexora-server] 会话全文索引同步失败：', error)
    }
    // 有 pending 项的会话：先推一帧可见快照，再尝试领取队首。
    for (const sessionId of new Set(this.queue.pendingSessionIds())) {
      this.publishQueue(sessionId)
      this.dispatchQueue(sessionId)
    }
  }

  /** C-8：读会话落盘的嵌套深度（`getAgentDepth` 的回落来源）。 */
  depthOf(sessionId: string): number | undefined {
    const record = this.records.find((item) => item.sessionId === sessionId)
    const depth = record?.delegationDepth
    return typeof depth === 'number' && Number.isFinite(depth) ? depth : undefined
  }

  /** C-8：写回会话落盘的嵌套深度（取单调最大值，避免旧值覆盖新值）。 */
  rememberDepth(sessionId: string, depth: number): void {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return
    const next = Math.max(record.delegationDepth ?? 0, Math.max(0, depth))
    if (record.delegationDepth === next) return
    record.delegationDepth = next
    this.dirty.add(sessionId)
    this.persist()
  }

  private shardFile(sessionId: string): string {
    return path.join(this.shardDir, `${sessionId}.json`)
  }

  private archiveFile(sessionId: string): string {
    return path.join(this.shardDir, `${sessionId}.archive.jsonl`)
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

  private readonly searchIndex = new SessionSearchIndex()

  /** X-10：从事件流抽取未裁剪的 tool/result 与 assistant/message 文本及维度。 */
  private eventSearchDocs(record: SessionRecord): Array<{
    text: string
    seq: number
    turn?: number
    step?: number
    toolName?: string
    isError: boolean
  }> {
    const out: Array<{ text: string; seq: number; turn?: number; step?: number; toolName?: string; isError: boolean }> = []
    for (const event of record.events) {
      if (event.type !== 'tool/result' && event.type !== 'assistant/message') continue
      const data = (event.data ?? {}) as Record<string, unknown>
      let text = resultTextFromData(data)
      if (text.length === 0 && data.output !== undefined) {
        const outRec = data.output as { stdout?: unknown }
        text = typeof outRec?.stdout === 'string' ? outRec.stdout : safeStringify(data.output) ?? ''
      }
      if (text.length === 0) continue
      out.push({
        text,
        seq: event.seq,
        ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
        ...(typeof data.step === 'number' ? { step: data.step } : {}),
        ...(typeof data.callName === 'string' ? { toolName: data.callName } : {}),
        isError: data.error !== undefined,
      })
    }
    return out
  }

  private indexDocOf(record: SessionRecord) {
    return {
      sessionId: record.sessionId,
      title: record.title,
      bodies: [...record.messages.map((message) => message.content), ...this.eventSearchDocs(record).map((d) => d.text)],
      updatedAt: record.updatedAt,
      workspaceId: record.workspaceId,
    }
  }

  /** G-7：全量或指定会话重建全文索引（session.index.rebuild RPC / 检查点回滚后调用）。 */
  rebuildSearchIndex(sessionId?: string): { indexed: number } {
    if (sessionId !== undefined) {
      const record = this.records.find((item) => item.sessionId === sessionId)
      if (record === undefined) {
        this.searchIndex.removeDocument(sessionId)
        this.searchIndex.flush()
        return { indexed: 0 }
      }
      this.searchIndex.updateDocument(this.indexDocOf(record))
      this.searchIndex.flush()
      return { indexed: 1 }
    }
    const count = this.searchIndex.syncIncremental(this.records.map((record) => this.indexDocOf(record)), true)
    this.searchIndex.flush()
    return { indexed: count }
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
      this.searchIndex.updateDocument(this.indexDocOf(record))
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
    const projectionValues: Record<string, unknown> = {
      ...(record.title.length > 0 ? { title: record.title } : {}),
      ...sessionProjections.snapshotFor(record.sessionId),
    }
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
      // C-12：projections.values 播种 title + 已落盘的 todos / goal / plan 等单元值。
      ...(Object.keys(projectionValues).length === 0
        ? {}
        : { projections: { asOfSeq: Math.max(1, record.seq), values: projectionValues } }),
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
      // token 级流式 delta 只用于实时流；assistant/message 落定时已带完整内容。
      // 标记 ignorable 只是声明语义（客户端照常折叠在场的事件），归档时不会丢掉消息。
      ...(type === 'assistant/chunk' ? { ignorable: true as const } : {}),
      ...(options?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }),
      ...(options?.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }),
    }
    record.events.push(event)
    record.updatedAt = event.time
    this.dirty.add(record.sessionId)
    if (record.events.length > MAX_SESSION_EVENTS) {
      this.archiveOverflow(record)
    }
    return event
  }

  /**
   * 把超出上限的最老前缀事件**原样搬迁**到 append-only JSONL 归档，而不是直接丢弃。
   * 只用 splice(0, cut) 切前缀（优先落在 turn/start 边界），保证：
   *   - 任何消息（user/message / assistant/message / tool/*）都不会凭空消失；
   *   - 归档 + 活跃事件的 seq 严格连续，满足客户端 loadOlder 的接缝连续性校验
   *     以及 acceptLiveEvent 的 `event.seq > tailSeq + 1` 空洞检测。
   */
  private archiveOverflow(record: SessionRecord): void {
    const overflow = record.events.length - MAX_SESSION_EVENTS
    let cut = overflow
    for (let i = overflow; i < record.events.length; i += 1) {
      if (record.events[i]?.type === 'turn/start') {
        cut = i
        break
      }
    }
    if (cut <= 0) return
    const prefix = record.events.splice(0, cut)
    this.writeArchiveLines(record.sessionId, prefix)
  }

  private writeArchiveLines(sessionId: string, events: readonly SessionEvent[]): void {
    if (events.length === 0) return
    try {
      fs.mkdirSync(this.shardDir, { recursive: true })
      const text = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
      fs.appendFileSync(this.archiveFile(sessionId), text, 'utf8')
    } catch (error) {
      console.warn(`[wexora-server] 写入会话 ${sessionId} 事件归档失败：`, error)
    }
  }

  private readArchiveEvents(sessionId: string): SessionEvent[] {
    let raw: string
    try {
      raw = fs.readFileSync(this.archiveFile(sessionId), 'utf8')
    } catch {
      return []
    }
    const out: SessionEvent[] = []
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        const parsed = JSON.parse(line) as SessionEvent
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.seq === 'number') out.push(parsed)
      } catch {
        // 崩溃时最后一行可能写了一半：跳过残缺尾行，不阻塞其它历史读取。
      }
    }
    return out.sort((a, b) => a.seq - b.seq)
  }

  /** 归档前缀 + 活跃窗口拼成完整连续事件流（供分页 / 分叉 / 导出按 seq 读取）。 */
  private allEvents(record: SessionRecord): SessionEvent[] {
    const archive = this.readArchiveEvents(record.sessionId)
    if (archive.length === 0) return [...record.events]
    return [...archive, ...record.events]
  }

  /** 落库并推给 mux 流（会话面帧）。 */
  private emit(record: SessionRecord, type: string, data: unknown, options?: { surfaceOp?: 'append' | 'replace'; sourceEventSeqs?: number[] }): SessionEvent {
    const event = this.append(record, type, data, options)
    // P1-3：工具事件附带 presentation view（card:'terminal' / 'diff' / 'web' / 'search'），
    // 客户端 fold 进 block.callView / block.resultView，官方原子卡片与自绘适配器都能直接渲染。
    const view = toolViewOfEvent(event)
    // 帧载荷必须是完整的 MuxFrame（含 type 判别位），否则客户端 schema 解析失败即丢弃。
    eventBus.publishMux('session/event', {
      type: 'session/event',
      sessionId: record.sessionId,
      event,
      ...(view === undefined ? {} : { view }),
    })
    return event
  }

  list(_payload?: unknown): { items: SessionSummary[] } {
    const items = [...this.records]
      // 置顶优先，其次最近活跃（P8-02）。
      .sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.updatedAt - a.updatedAt)
      .map((r) => this.summary(r))
    return { items }
  }

  /**
   * G-7 / C-7：跨会话全文检索（倒排索引候选召回 + 精确短语复核 + 游标分页）。
   *
   * - scope='fulltext'（默认，保持现有行为）：标题 + 消息 + 工具结果；
   * - scope='title'：只搜标题；
   * - 查询按字面短语处理（引号 / OR / NEAR / * 都是普通字符，不解析成查询语法）；
   * - 返回 title / snippet（≤240 码点）/ offset / score / hasMore / nextCursor，
     hasMore 不再恒为 false。
   */
  search(
    query: string,
    options?: { scope?: 'title' | 'fulltext'; cursor?: string; limit?: number; workspaceId?: string },
  ): {
    items: Array<{
      sessionId: string
      title: string
      snippet: string
      offset: number
      score?: number
      eventSeq?: number
      turn?: number
      step?: number
      toolName?: string
    }>
    hasMore: boolean
    nextCursor?: string
  } {
    // X-10：支持 tool:<name> 与 isError:true|false 语义过滤前缀（按事件维度精确复核）。
    let toolFilter: string | undefined
    let isErrorFilter: boolean | undefined
    const cleanedQuery = query
      .replace(/\b(tool|isError):([^\s]+)/gi, (all, key: string, value: string) => {
        if (key.toLowerCase() === 'tool') toolFilter = value.toLowerCase()
        else isErrorFilter = value.toLowerCase() === 'true'
        void all
        return ' '
      })
      .replace(/\s+/g, ' ')
      .trim()
    const needle = cleanedQuery.toLowerCase()
    if (needle.length === 0 && toolFilter === undefined && isErrorFilter === undefined) return { items: [], hasMore: false }
    const scope = options?.scope === 'title' ? 'title' : 'fulltext'
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 20)))
    let offset = 0
    const rawCursor = options?.cursor
    if (typeof rawCursor === 'string' && rawCursor.length > 0) {
      if (/^\d+$/.test(rawCursor)) offset = Number(rawCursor)
      else {
        try {
          const decoded = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')) as { offset?: unknown }
          if (typeof decoded.offset === 'number' && Number.isFinite(decoded.offset) && decoded.offset >= 0) {
            offset = Math.floor(decoded.offset)
          }
        } catch {
          offset = 0
        }
      }
    }

    interface SearchHit {
      index: number
      source: string
      eventSeq?: number
      turn?: number
      step?: number
      toolName?: string
    }
    const matchesExact = (record: SessionRecord): SearchHit | null => {
      if (scope === 'title') {
        const index = record.title.toLowerCase().indexOf(needle)
        return index >= 0 ? { index, source: record.title } : null
      }
      const haystacks: Array<{ text: string; meta?: Omit<SearchHit, 'index' | 'source'>; isEvent: boolean; isError?: boolean }> = [
        { text: record.title, isEvent: false },
        ...record.messages.map((message) => ({ text: message.content, isEvent: false })),
        ...this.eventSearchDocs(record).map((doc) => ({
          text: doc.text,
          meta: {
            eventSeq: doc.seq,
            ...(doc.turn === undefined ? {} : { turn: doc.turn }),
            ...(doc.step === undefined ? {} : { step: doc.step }),
            ...(doc.toolName === undefined ? {} : { toolName: doc.toolName }),
          },
          isEvent: true,
          isError: doc.isError,
        })),
      ]
      for (const item of haystacks) {
        if (toolFilter !== undefined || isErrorFilter !== undefined) {
          if (!item.isEvent) continue
          if (toolFilter !== undefined && !(item.meta?.toolName ?? '').toLowerCase().includes(toolFilter)) continue
          if (isErrorFilter !== undefined && item.isError !== isErrorFilter) continue
        }
        if (needle.length === 0 && (toolFilter !== undefined || isErrorFilter !== undefined)) {
          return { index: 0, source: item.text.slice(0, 200), ...(item.meta ?? {}) }
        }
        const index = item.text.toLowerCase().indexOf(needle)
        if (index >= 0) return { index, source: item.text, ...(item.meta ?? {}) }
      }
      return null
    }

    let ranked: Array<{ record: SessionRecord; score: number }> = []
    if (scope === 'fulltext' && tokenize(cleanedQuery).length > 0) {
      const byId = new Map(this.records.map((record) => [record.sessionId, record] as const))
      const candidates = this.searchIndex.candidates(cleanedQuery, { scope: 'fulltext', workspaceId: options?.workspaceId })
      for (const candidate of candidates) {
        const record = byId.get(candidate.sessionId)
        if (record === undefined) continue
        const hit = matchesExact(record)
        if (hit !== null) ranked.push({ record, score: candidate.score })
      }
    } else {
      for (const record of this.records) {
        if (options?.workspaceId !== undefined && record.workspaceId !== options.workspaceId) continue
        if (matchesExact(record) !== null) ranked.push({ record, score: 1 })
      }
    }
    // C-7：以 updatedAt desc 为主、命中权重为辅排序（保证翻页顺序稳定且新会话在前）。
    ranked = ranked.sort((a, b) => b.record.updatedAt - a.record.updatedAt || b.score - a.score)

    const slice = ranked.slice(offset, offset + limit)
    const items = slice.map(({ record, score }) => {
      const hit = matchesExact(record) ?? { index: 0, source: record.title }
      const start = Math.max(0, hit.index - 40)
      const rawSnippet = hit.source.slice(start, start + 200)
      const snippet = Array.from(rawSnippet).slice(0, 240).join('')
      // offset 指向 snippet 内的命中起点（前端可直接 snippet.slice(offset, offset + query.length) 高亮）。
      const offsetInSnippet = Math.max(0, Array.from(hit.source.slice(start, hit.index)).length)
      return {
        sessionId: record.sessionId,
        title: record.title,
        snippet,
        offset: offsetInSnippet,
        score,
        ...(hit.eventSeq === undefined ? {} : { eventSeq: hit.eventSeq }),
        ...(hit.turn === undefined ? {} : { turn: hit.turn }),
        ...(hit.step === undefined ? {} : { step: hit.step }),
        ...(hit.toolName === undefined ? {} : { toolName: hit.toolName }),
      }
    })
    const hasMore = offset + slice.length < ranked.length
    return {
      items,
      hasMore,
      ...(hasMore ? { nextCursor: Buffer.from(JSON.stringify({ offset: offset + slice.length })).toString('base64url') } : {}),
    }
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
    /** C-8：子智能体会话的嵌套深度（0 = 顶层）。 */
    delegationDepth?: number
  }): { sessionId: string; agentPreset?: string } {
    const limits = tenantLimits()
    if (limits.sessions !== undefined && this.records.length >= limits.sessions) {
      throw new RpcFailure('tenant-quota-exceeded', `租户会话数已达上限 ${limits.sessions}`, { quota: 'sessions', limit: limits.sessions })
    }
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
      // C-8：子智能体会话在创建时就落盘自己的嵌套深度，重启后仍受
      // `maxAgentDepth` 约束。
      ...(payload.delegationDepth === undefined ? {} : { delegationDepth: payload.delegationDepth }),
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
    if (payload.agentPreset !== undefined) this.onAgentPresetApplied?.(sessionId, payload.agentPreset)
    return { sessionId, ...(payload.agentPreset === undefined ? {} : { agentPreset: payload.agentPreset }) }
  }

  history(
    sessionId: string,
    options?: { limit?: number; sinceSeq?: number; maxMessages?: number; beforeSeq?: number; projectionKeys?: string[] },
  ): {
    events: Array<{ event: SessionEvent }>
    hasMore: boolean
    projections?: { asOfSeq: number; values: Record<string, unknown> }
  } {
    const record = this.record(sessionId)
    const maxMessages = options?.maxMessages

    // 框架客户端分页契约（dsh-host-apiproxy paginate）：
    // 按 maxMessages 个 append 来源的 user/message + assistant/message 从尾部往回数，
    // 切缝对齐到消息组起点（含 sourceEventSeqs 指向的 chunk seq），页面是连续 seq 段。
    if (maxMessages !== undefined || options?.beforeSeq !== undefined) {
      const all = this.allEvents(record)
      const window = options?.beforeSeq === undefined ? all : all.filter((event) => event.seq < options.beforeSeq!)
      const pageSize = Math.max(1, Math.min(500, Math.floor(maxMessages ?? 50)))
      let cutSeq = 0
      let count = 0
      for (let i = window.length - 1; i >= 0; i -= 1) {
        const event = window[i]!
        if (!HISTORY_MESSAGE_TYPES.has(event.type) || event.surfaceOp !== 'append') continue
        count += 1
        let groupStartSeq = event.seq
        if (Array.isArray(event.sourceEventSeqs)) {
          for (const seq of event.sourceEventSeqs) {
            if (typeof seq === 'number' && seq < groupStartSeq) groupStartSeq = seq
          }
        }
        if (count >= pageSize) {
          cutSeq = groupStartSeq
          break
        }
      }
      let cutIndex = cutSeq === 0 ? 0 : window.findIndex((candidate) => candidate.seq >= cutSeq)
      if (cutIndex < 0) cutIndex = window.length
      const page = window.slice(cutIndex)
      const hasMore = cutIndex > 0
      return {
        events: page.map(historyEntryOf),
        hasMore,
        ...(options?.beforeSeq === undefined ? { projections: this.historyProjections(record, options?.projectionKeys) } : {}),
      }
    }

    const all = this.allEvents(record)
    const since = options?.sinceSeq
    let events = since === undefined ? all : all.filter((event) => event.seq > since)
    // 显式 limit 时给最近的 limit 条（与旧行为一致）；无参数默认全量返回完整事件流，
    // 兼容子智能体历史回放 / 产出扫描 / 本地脚本等既有调用方。
    const limit = options?.limit === undefined ? undefined : Math.max(1, Math.min(5_000, options.limit))
    const hasMore = limit !== undefined && events.length > limit
    if (hasMore && limit !== undefined) {
      events = since === undefined ? events.slice(-limit) : events.slice(0, limit)
    }
    return {
      events: events.map(historyEntryOf),
      hasMore,
      ...(since === undefined && limit !== undefined ? { projections: this.historyProjections(record, options?.projectionKeys) } : {}),
    }
  }

  private historyProjections(record: SessionRecord, projectionKeys?: readonly string[]): { asOfSeq: number; values: Record<string, unknown> } {
    const requested = projectionKeys !== undefined ? new Set(projectionKeys) : undefined
    const filter = (values: Record<string, unknown>): Record<string, unknown> =>
      requested === undefined ? values : Object.fromEntries(Object.entries(values).filter(([k]) => requested.has(k)))
    return {
      asOfSeq: record.seq,
      values: filter({
        ...(record.title.length > 0 ? { title: record.title } : {}),
        ...(record.contextUsage !== undefined
          ? {
              contextPressure: {
                pressureTokens: record.contextUsage.usedTokens,
                projectedTokens: record.contextUsage.usedTokens,
                contextWindow: record.contextUsage.window,
              },
              contextBreakdown: contextBreakdownProjection(record.contextUsage),
            }
          : {}),
        tokenUsage: record.tokenUsage ?? {
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
        },
        ...(record.sessionStats !== undefined ? { sessionStats: record.sessionStats } : {}),
      }),
    }
  }

  /** 计算并推送官方四个过程投影，点亮 Composer 上下文占用环与底部 StatsLine。 */
  private publishUsageProjections(
    record: SessionRecord,
    info?: {
      system: string
      memory?: string
      tools: Parameters<typeof buildContextUsage>[0]['tools']
      modelMs: number
      toolMs: number
      stepCount: number
      model: string
      /** L-3：当前 route 的 provider，用于查用户登记模型的上下文窗口。 */
      provider?: string
    },
  ): void {
    if (info !== undefined) {
      const prev = record.sessionStats ?? {
        turns: 0,
        steps: 0,
        llmMs: 0,
        toolMs: 0,
        ttftMs: 0,
        ttftSteps: 0,
        decodeMs: 0,
        decodeTokens: 0,
      }
      record.sessionStats = {
        turns: prev.turns + 1,
        steps: prev.steps + info.stepCount,
        llmMs: prev.llmMs + info.modelMs,
        toolMs: prev.toolMs + info.toolMs,
        ttftMs: prev.ttftMs,
        ttftSteps: prev.ttftSteps,
        decodeMs: prev.decodeMs,
        decodeTokens: prev.decodeTokens + (record.turnTokens ?? 0),
      }
      const model = info.model || record.model?.model || ''
      // L-3：优先用「用户为该 (provider, model) 登记的窗口」，其次历史快照，
      // 最后才是内置目录。此前只有第三级，设置页改的窗口完全不生效。
      const provider = info.provider ?? record.model?.provider ?? ''
      const window =
        this.enhancements?.modelWindow?.(provider, model) ??
        record.contextUsage?.window ??
        modelContextWindow(model, BUILTIN_PROVIDERS)
      record.contextUsage = buildContextUsage({
        system: info.system,
        ...(info.memory !== undefined ? { memory: info.memory } : {}),
        history: record.llmMessages ?? [],
        userText: '',
        tools: info.tools,
        model,
        window,
      })
    } else if (record.contextUsage !== undefined) {
      // 手动 /compact 后没有完整 system/tools 快照：保留原 system/tools 估算，
      // 把对话部分替换为摘要 tokens，避免压缩后占用环误掉到接近 0。
      const base = record.contextUsage
      const summaryTokens = estimateTokens(record.historySummary ?? '')
      const preserved = (base.breakdown ?? []).filter(
        (item) => item.kind === 'system' || item.kind === 'tools' || item.kind === 'memory',
      )
      const preservedTokens = preserved.reduce((sum, item) => sum + item.tokens, 0)
      const breakdown = [...preserved, { kind: 'history' as const, tokens: summaryTokens }]
      record.contextUsage = {
        ...base,
        usedTokens: preservedTokens + summaryTokens,
        breakdown: breakdown.sort((a, b) => b.tokens - a.tokens),
      }
    }

    const values = this.historyProjections(record).values
    for (const key of ['contextPressure', 'contextBreakdown', 'tokenUsage', 'sessionStats'] as const) {
      if (values[key] === undefined) continue
      eventBus.publishMux('session/projection', {
        type: 'session/projection',
        sessionId: record.sessionId,
        key,
        value: values[key],
        seq: record.seq,
      })
    }
    this.dirty.add(record.sessionId)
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
  /** A-8：O(1) 运行态查询（避免 list() 全量排序 + summary 映射）。 */
  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId)
  }

  /** A-8：按 bot 保留最近 keep 个自动化独立会话，超出的非运行会话移除。 */
  pruneAutomationSessions(botId: string, keep: number): { removed: number } {
    const limit = Math.max(1, Math.floor(keep))
    const candidates = this.records
      .filter((record) => record.botId === botId && record.botChatKind === 'automation' && !record.running)
      .sort((a, b) => b.createdAt - a.createdAt)
    const stale = candidates.slice(limit)
    for (const item of stale) {
      if (this.running.has(item.sessionId)) continue
      this.remove(item.sessionId)
    }
    return { removed: stale.length }
  }

  remove(sessionId: string): { removed: boolean } {
    const index = this.records.findIndex((item) => item.sessionId === sessionId)
    if (index < 0) return { removed: false }
    this.records.splice(index, 1)
    this.dirty.delete(sessionId)
    this.searchIndex.removeDocument(sessionId)
    try {
      fs.rmSync(this.shardFile(sessionId), { force: true })
      fs.rmSync(this.archiveFile(sessionId), { force: true })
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
    // 侧栏 fork 不带 atSeq：完整分叉必须同时复制事件流与上下文，
    // 之前 events 置空但 llmMessages 全量继承 → 界面空白、模型却记得全部历史。
    const allEvents = this.allEvents(source).map((event) => structuredClone(event))
    const { archive, active } = splitArchiveTail(allEvents)
    const forked: SessionRecord = {
      ...structuredClone(source),
      sessionId: sessionId2,
      events: active,
      seq: source.seq,
      updatedAt: now,
      createdAt: now,
      running: false,
      title: source.title.length > 0 ? `${source.title} (副本)` : '',
      // 继承了有意义的标题就不要再自动生成；空白副本保留自动标题资格。
      titleAuto: source.title.length > 0 ? false : source.titleAuto,
      // 分享 token 不能跟着分叉走。
      share: undefined,
      messageFeedback: undefined,
    }
    if (archive.length > 0) this.writeArchiveLines(sessionId2, archive)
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
    caps: { tools?: string[]; writeScope?: string[]; role?: string; mode?: 'task' | 'continuable' },
  ): void {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return
    if (caps.tools !== undefined) record.toolAllowlist = [...new Set(caps.tools)]
    if (caps.writeScope !== undefined) record.writeScope = [...caps.writeScope]
    if (caps.role !== undefined && caps.role.trim().length > 0) record.subagentRole = caps.role.trim()
    if (caps.mode !== undefined) record.subagentMode = caps.mode
    this.dirty.add(sessionId)
    this.persist()
  }

  /** X-7：已知的本会话指令文件路径集合（嵌套发现去重用）。 */
  knownInstructionPathsOf(sessionId: string): Set<string> {
    return new Set(this.knownInstructionFiles.get(sessionId) ?? [])
  }

  /** X-7：追加嵌套发现到的指令文件内容，下一轮随项目指引注入。 */
  addSessionInstructions(
    sessionId: string,
    entries: Array<{ path: string; text: string }>,
  ): string[] {
    const record = this.record(sessionId)
    const added: string[] = []
    for (const entry of entries) {
      const text = truncateUtf8(entry.text, 24_000).trim()
      if (text.length === 0) continue
      const next = truncateByEstimateTokens(text, 3_000, estimateTokens)
      if (record.extraInstructions?.[entry.path] === next) continue
      record.extraInstructions = { ...(record.extraInstructions ?? {}), [entry.path]: next }
      added.push(entry.path)
    }
    if (added.length > 0) {
      this.dirty.add(sessionId)
      this.persist()
    }
    return added
  }

  /** X-7：read_file / write_file / edit_file 成功后做嵌套指令发现，返回新发现的文件路径。 */
  discoverInstructionsNear(sessionId: string, touchedFilePath: string): string[] {
    const record = this.record(sessionId)
    if (!touchedFilePath || touchedFilePath.trim().length === 0) return []
    const cwd = record.cwd || process.cwd()
    const absTarget = path.resolve(cwd, touchedFilePath)
    const rootDir = findInstructionRoot(cwd)
    const dirs = directoriesBetween(rootDir, path.dirname(absTarget))
    const known = this.knownInstructionFiles.get(sessionId) ?? new Set<string>()
    const fresh: Array<{ path: string; text: string }> = []
    for (const dir of dirs) {
      for (const name of INSTRUCTION_CANDIDATE_NAMES) {
        const file = path.join(dir, name)
        if (known.has(file) || record.extraInstructions?.[file] !== undefined) continue
        try {
          if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue
          const raw = truncateUtf8(fs.readFileSync(file, 'utf8'), 32_000)
          if (raw.trim().length === 0) continue
          const parts = parseInstructionText(raw)
          fresh.push({ path: file, text: parts.guidance.trim().length > 0 ? parts.guidance : raw })
          known.add(file)
        } catch {
          /* 读不到跳过 */
        }
      }
    }
    this.knownInstructionFiles.set(sessionId, known)
    const added = this.addSessionInstructions(sessionId, fresh)
    if (added.length > 0) {
      this.emitSessionNotice(sessionId, 'session/instructions', { files: added, sourcePath: touchedFilePath })
    }
    return added
  }

  /** X-7：向会话事件流写入一条通知事件并广播 + 落盘。 */
  emitSessionNotice(sessionId: string, type: string, data: unknown): void {
    const record = this.record(sessionId)
    this.emit(record, type, data)
    this.dirty.add(sessionId)
    this.persist()
  }

  /** 会话属于哪个 bot（P0 bot 内核）；普通会话返回 undefined。 */
  botIdOf(sessionId: string): string | undefined {
    return this.records.find((item) => item.sessionId === sessionId)?.botId
  }

  /**
   * G-8：fork 初始上下文——取截至最后一个已闭合回合的已定稿文本前缀。
   * 只取 record.messages 里的 user / assistant 纯文本（不含任何 tool_calls 结构），
   * 从根上避免 fork 复制「有 tool_call 无 tool_result」的开放轮次导致 provider 报错。
   */
  forkContextOf(sessionId: string, maxChars = 24_000): string {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return ''
    const lines: string[] = []
    for (const message of record.messages) {
      if (message.role !== 'user' && message.role !== 'assistant') continue
      const text = (message.content ?? '').trim()
      if (text.length === 0) continue
      lines.push((message.role === 'user' ? '用户：' : '助手：') + text)
    }
    const joined = lines.join('\n\n')
    return joined.length > maxChars ? joined.slice(-maxChars) : joined
  }

  /** A-1：目标续跑前检查队列——已暂停或已有人工消息排队时本轮让位（不消耗轮次号）。 */
  goalQueueYields(sessionId: string): boolean {
    return this.queue.isPaused(sessionId) || this.queue.list(sessionId).items.length > 0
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

  /** U-5：按回合号取分段耗时与成本；指定 turn 时不拿其它轮数据冒充。 */
  turnTimingFor(sessionId: string, turn?: number): SessionRecord['turnTiming'] | undefined {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return undefined
    if (turn === undefined) return record.turnTiming
    const exact = record.turnTimings?.[String(turn)]
    if (exact !== undefined) return exact
    return record.turnTiming?.turn === turn ? record.turnTiming : undefined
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
    const { meta } = this.saveAttachmentBuffer(sessionId, input)
    return { attachmentId: meta.id, name: meta.name, mimeType: meta.mimeType, size: meta.size, path: meta.path }
  }

  /** 保存附件字节并落盘元数据（内部复用：RPC 上传 / prompt 内联 base64 图片）。 */
  saveAttachmentBuffer(
    sessionId: string,
    input: { name?: string; mimeType?: string; data?: string },
  ): {
    meta: { id: string; name: string; mimeType: string; size: number; path: string }
    buffer: Buffer
    base64: string
  } {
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
    const tenantQuota = tenantLimits()
    if (tenantQuota.storageBytes !== undefined && tenantStorageBytes() + buffer.length > tenantQuota.storageBytes) {
      throw new RpcFailure('tenant-quota-exceeded', '租户存储空间已达上限', { quota: 'storageBytes', limit: tenantQuota.storageBytes })
    }
    const mimeType = normalizeImageMime(input.mimeType)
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
    return { meta: attachment, buffer, base64: buffer.toString('base64') }
  }

  /** 把已落盘的附件转成客户端 `imageAttachmentRefSchema` 要求的引用（含宽高）。 */
  private attachmentRef(meta: { id: string; name: string; mimeType: string; size: number; path: string }, buffer?: Buffer): ImageAttachmentRef {
    const mediaType = IMAGE_MEDIA_TYPES.has(meta.mimeType) ? meta.mimeType : 'image/png'
    let bytes = meta.size
    let dims: { width: number; height: number } = { width: 1, height: 1 }
    try {
      const raw = buffer ?? fs.readFileSync(meta.path)
      bytes = raw.length
      dims = imageDimensions(raw, mediaType)
    } catch {
      /* 尺寸解析失败退回正整数占位，保证 schema 通过 */
    }
    return {
      attachmentId: meta.id,
      mediaType,
      bytes,
      width: dims.width,
      height: dims.height,
      ...(meta.name.length > 0 ? { name: meta.name } : {}),
    }
  }

  /**
   * 官方历史图片读取契约（`session.attachment` 读分支，`Session.readAttachment`）：
   * 返回 `{ attachment: ImageAttachmentRef, data: base64 }`，且必须过
   * 客户端 `sessionAttachmentValueSchema`（宽高为正整数、mediaType 限四种图片格式）。
   */
  readAttachment(sessionId: string, attachmentId: string): { attachment: ImageAttachmentRef; data: string } {
    const record = this.record(sessionId)
    const meta = record.attachments?.find((item) => item.id === attachmentId)
    if (meta === undefined) {
      throw new RpcFailure('attachment-error', `attachment "${attachmentId}" is not referenced by this session`, {
        reason: 'ATTACHMENT_NOT_REFERENCED',
      })
    }
    let buffer: Buffer
    try {
      buffer = fs.readFileSync(meta.path)
    } catch {
      throw new RpcFailure('attachment-error', `attachment "${attachmentId}" file is missing`, { reason: 'ATTACHMENT_MISSING' })
    }
    const attachment = this.attachmentRef(meta, buffer)
    return { attachment, data: buffer.toString('base64') }
  }

  /** 上传并直接返回 `sessionAttachmentValueSchema` 兼容结果（供 methods.ts 上传分支）。 */
  uploadAttachmentValue(
    sessionId: string,
    input: { name?: string; mimeType?: string; data?: string },
  ): { attachment: ImageAttachmentRef; data: string } {
    const { meta, buffer } = this.saveAttachmentBuffer(sessionId, input)
    const mediaType = IMAGE_MEDIA_TYPES.has(meta.mimeType) ? meta.mimeType : null
    if (mediaType === null) {
      throw new RpcFailure('attachment-error', `unsupported image media type "${meta.mimeType}"`, {
        reason: 'UNSUPPORTED_IMAGE_MEDIA_TYPE',
      })
    }
    return { attachment: this.attachmentRef({ ...meta, mimeType: mediaType }, buffer), data: buffer.toString('base64') }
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
  /** X-7：每个会话已知的指令文件路径（含嵌套发现写入的 extraInstructions）。 */
  private readonly knownInstructionFiles = new Map<string, Set<string>>()
  /** X-7：已上报过 `session/instructions-ignored` 的 ignored 签名，避免每轮重复发。 */
  private readonly instructionIgnoredSig = new Map<string, string>()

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

  private thinkingBudgetRouteProvider: ((kind: string) => number | undefined) | undefined
  private titleRouteProvider: (() => { provider: string; model: string } | undefined) | undefined

  /** L-8：接入 `agent-model-routing.thinkingBudget` 档位解析（code / chat / default）。 */
  setThinkingBudgetRouteProvider(provider: (kind: string) => number | undefined): void {
    this.thinkingBudgetRouteProvider = provider
  }

  /** L-8：标题辅助模型路由（未设置时返回 undefined，回落会话主模型）。 */
  setTitleRouteProvider(provider: () => { provider: string; model: string } | undefined): void {
    this.titleRouteProvider = provider
  }

  thinkingBudget(kind = 'default'): number | undefined {
    try {
      const routed = this.thinkingBudgetRouteProvider?.(kind)
      if (routed !== undefined) return routed > 0 ? routed : undefined
      if (this.thinkingBudgetRouteProvider !== undefined) return undefined
      const value = this.thinkingBudgetProvider?.()
      return typeof value === 'number' && value > 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  /**
   * L-2：当前 route 的单次输出上限。
   *
   * 解析委托给 `enhancements.maxOutputTokens`（宿主按用户在设置页为该
   * provider/model 登记的 `modelOverrides` / 模型条目 / `defaultMaxTokens` /
   * 内置目录 `CatalogModel.maxTokens` 顺序解析）。
   * 只接受 > 0 的有限数字；未配置或取值非法一律降级为「不限制」。
   */
  private maxOutputTokens(provider: string, model: string): number | undefined {
    try {
      const configured = this.enhancements?.maxOutputTokens?.(provider, model)
      return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
        ? Math.floor(configured)
        : undefined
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
  /**
   * X-7：项目指令候选链合并读取（替代旧版「第一个命中即 return、无大小上限」）。
   * - 加载用户级 + 项目根到 cwd 的 WEXORA.md / AGENTS.md / AGENTS.local.md（SHA-1 折叠 + 48KB 预算）；
   * - 合并嵌套发现动态收集的 `record.extraInstructions`；
   * - 记录 `record.instructionDigest` 并在变化时发 `session/instructions-changed`；
   * - `## Contract` / `## Identity` / 未知标题的槽位名进 `session/instructions-ignored`（内容仍按 user 项目文本注入）。
   */
  private readProjectPrompt(record: SessionRecord): PromptFile | undefined {
    const result = loadInstructionChain({ cwd: record.cwd, maxBytes: 48_000, maxSourceBytes: 256_000 })
    const guidanceParts: string[] = []
    const ignored: Array<{ path: string; heading: string }> = []
    for (const item of result.chain) {
      const parts = parseInstructionText(item.text)
      if (parts.guidance.trim().length > 0) guidanceParts.push(parts.guidance)
      for (const heading of parts.ignored) ignored.push({ path: item.path, heading })
    }
    const extra = Object.entries(record.extraInstructions ?? {}).sort(([a], [b]) => a.localeCompare(b))
    for (const [, text] of extra) guidanceParts.push(text)

    // 模块化项目规则 `.wexora/rules/*.md`（always / specificFiles / model 三种生效方式）。
    const rootDir = findInstructionRoot(record.cwd)
    const modular = listModularRules(rootDir)
    if (modular.length > 0) {
      const promptText = record.messages
        .filter((m) => m.role === 'user' && typeof m.content === 'string')
        .slice(-3)
        .map((m) => m.content)
        .join('\n')
      const block = buildRulesPromptBlock(selectActiveRules(modular, { text: promptText }))
      if (block.trim().length > 0) guidanceParts.push(block)
    }

    const knownPaths = new Set(result.chain.map((item) => item.path))
    for (const [filePath] of extra) knownPaths.add(filePath)
    for (const rule of modular) knownPaths.add(rule.path)
    this.knownInstructionFiles.set(record.sessionId, knownPaths)

    const digest = sha1Hex(
      JSON.stringify({
        files: result.chain.map((item) => [item.path, item.digest]),
        extra: extra.map(([filePath, text]) => [filePath, sha1Hex(text)]),
        rules: modular.map((rule) => [rule.path, rule.digest]),
      }),
    )
    if (record.instructionDigest !== digest) {
      const previous = record.instructionDigest
      record.instructionDigest = digest
      this.dirty.add(record.sessionId)
      if (result.chain.length > 0 || extra.length > 0 || modular.length > 0) {
        this.emit(record, 'session/instructions-changed', {
          ...(previous === undefined ? {} : { previous }),
          digest,
          files: [...result.chain.map((item) => item.path), ...modular.map((rule) => rule.path)],
          omitted: result.omitted,
          totalBytes: result.totalBytes,
        })
      }
    }
    const ignoredSig = JSON.stringify(ignored)
    if (ignored.length > 0 && this.instructionIgnoredSig.get(record.sessionId) !== ignoredSig) {
      this.instructionIgnoredSig.set(record.sessionId, ignoredSig)
      this.emit(record, 'session/instructions-ignored', { items: ignored })
    }

    if (guidanceParts.length === 0) return undefined
    const merged = guidanceParts.join('\n\n')
    // 10k token 硬顶：即使 500KB 中文 AGENTS.md 且走 developer 通道，system 指令部分也远低于 12k token。
    const capped = truncateByEstimateTokens(merged, 10_000, estimateTokens)
    return { guidance: capped }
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
    // L-3：用户登记模型的窗口优先，内置目录只作兜底。
    const window =
      this.enhancements?.modelWindow?.(selection?.provider ?? '', model) ?? modelContextWindow(model, BUILTIN_PROVIDERS)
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
    // agent-busy 在客户端 rpcErrorSchema 白名单内（details.reason），中文提示不会变成 ZodError。
    if (record.running) {
      throw new RpcFailure('agent-busy', '当前回合正在运行，请等回合结束后再压缩上下文', {
        reason: '当前回合正在运行，请等回合结束后再压缩上下文',
      })
    }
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
    this.publishUsageProjections(record)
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
    eventBus.publish('mux', 'session/queue', this.queueFrame(sessionId))
  }

  private queueFrame(sessionId: string): { type: 'session/queue'; sessionId: string; items: unknown[] } {
    const view = this.queue.list(sessionId)
    const items = view.items
      .filter((item) => item.status === 'pending')
      .map((item) => ({
        id: item.id,
        message: {
          // P0-1：官方 Session.prompt 不带 requestId 时入队 requestId 曾为 undefined，
          // JSON 序列化后 message.id 缺失，触发客户端 messageSchema 严格校验整帧丢弃。
          id: item.requestId && item.requestId.length > 0 ? item.requestId : item.id,
          role: 'user' as const,
          content: [
            ...(item.content.length > 0 ? [{ type: 'text' as const, text: item.content }] : []),
            ...(item.attachments ?? []).map(() => ({ type: 'image' as const })),
          ],
          source: { kind: 'user' },
        },
        placement: 'queued' as const,
      }))
    // B1：待注入插话以 placement:'steering' 附在同一快照尾部。官方 ChatView 会把它
    // 渲染为会话流末尾的用户样式气泡，QueueDock 只显示 placement==='queued' 的行，
    // 因此排队与插话在界面上天然分离。注入后由持久 user/message 让气泡无缝交接。
    const steering = (this.pendingSteers.get(sessionId) ?? []).map((item) => ({
      id: item.queueId,
      message: {
        id: item.messageId,
        role: 'user' as const,
        content: item.blocks,
        source: { kind: 'user' },
      },
      placement: 'steering' as const,
    }))
    return { type: 'session/queue', sessionId, items: [...items, ...steering] }
  }

  private hasPendingSteers(sessionId: string): boolean {
    return (this.pendingSteers.get(sessionId)?.length ?? 0) > 0
  }

  private pushPendingSteer(sessionId: string, item: PendingSteerItem): void {
    const list = this.pendingSteers.get(sessionId)
    if (list === undefined) this.pendingSteers.set(sessionId, [item])
    else list.push(item)
    this.publishQueue(sessionId)
  }

  /**
   * B1：在工具边界排空插话——必须在本批所有 tool result 都已 push 进 `llmMessages`
   * 之后、下一次模型请求之前调用，绝不插在 assistant tool_calls 与 tool result 之间。
   * 先广播持久 `user/message` 再发 `session/queue` 快照，客户端队列镜像会按 messageId
   * 立即退役待注入气泡，无空档也不重复。返回本次注入条数。
   */
  private drainPendingSteers(record: SessionRecord, turn: number, llmMessages: LlmMessage[]): number {
    const list = this.pendingSteers.get(record.sessionId)
    if (list === undefined || list.length === 0) return 0
    const items = list.splice(0, list.length)
    this.pendingSteers.delete(record.sessionId)
    for (const item of items) {
      const hasText = item.text.trim().length > 0
      const refContext = hasText ? this.buildReferenceContext(record, item.text) : ''
      llmMessages.push({
        role: 'user',
        turn,
        content: (hasText ? item.text : '（图片消息）') + refContext,
        ...(item.images.length > 0 ? { images: item.images } : {}),
      })
      record.messages.push({ role: 'user', content: item.text, time: Date.now() })
      const userMessage = { ...createUserMessage(item.blocks, { kind: 'user' }), id: item.messageId }
      this.emit(record, 'user/message', userMessage, { surfaceOp: 'append' })
    }
    this.dirty.add(record.sessionId)
    this.persistSoon()
    this.publishQueue(record.sessionId)
    return items.length
  }

  /**
   * B1：回合异常收尾 / 用户主动停止时，把未来得及注入的插话转回普通队列。
   * 自然收尾时紧接着由 `dispatchQueue` 领走；主动停止时队列处于 paused，留在
   * QueueDock 等用户显式恢复——任何情况下都不吞用户输入。
   */
  private requeueLeftoverSteers(sessionId: string): void {
    const list = this.pendingSteers.get(sessionId)
    if (list === undefined || list.length === 0) return
    this.pendingSteers.delete(sessionId)
    for (const item of list) {
      this.enqueue(sessionId, {
        content: item.text,
        requestId: item.messageId,
        ...(item.attachments !== undefined ? { attachments: item.attachments } : {}),
        ...(item.model !== undefined ? { model: item.model } : {}),
      })
    }
  }

  /**
   * 新 mux WebSocket 连接建立时的定向基线帧：先 `session/subscribed`（重置队列镜像
   * 与过期投影水位），紧跟该会话最新 `session/queue` 快照回填。修复刷新/重连后
   * 排队消息为空以及客户端 `subscribedLastSeq` 恒为 null 的问题。
   */
  muxBaselineFrames(): Array<{ method: string; payload: unknown }> {
    const frames: Array<{ method: string; payload: unknown }> = []
    for (const record of this.records) {
      frames.push({
        method: 'session/subscribed',
        payload: {
          type: 'session/subscribed',
          sessionId: record.sessionId,
          lastSeq: record.events.at(-1)?.seq ?? 0,
        },
      })
      frames.push({ method: 'session/queue', payload: this.queueFrame(record.sessionId) })
    }
    return frames
  }

  queueUpdate(
    sessionId: string,
    id: string,
    patch: { content?: string; attachments?: QueueItem['attachments']; model?: QueueItem['model'] },
  ): QueueItem {
    const item = this.queue.update(sessionId, id, patch)
    if (item === undefined) {
      throw new RpcFailure('queue-item-not-found', `queue item "${id}" not found or already started`, { itemId: id })
    }
    this.persist()
    this.publishQueue(sessionId)
    return item
  }

  queueRemove(sessionId: string, id: string): { removed: boolean } {
    // C-6：`starting` 项只在「本会话当前没有 in-flight 回合」时才可撤回——此时
    // 它已不可能被回合收尾收束，属于跨重启残留的孤儿项。有 in-flight 回合时
    // 仍拒绝删除，避免与正在执行的项抢状态。
    const inFlight = this.running.has(sessionId)
    const removed = this.queue.remove(sessionId, id, { allowStarting: !inFlight })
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
   * B1：Queue 与 Steer 分离后的逐条插话（QueueDock 行按钮 / 空草稿 Ctrl+Enter 批量插话）。
   * 运行中：原子地把该 pending 项从下一轮队列移出并转入插话缓冲，当前工具跑完后
   * 在安全边界注入，**绝不 abort 正在执行的命令**。若并发竞态下该项已被领取或回合
   * 刚结束，抛 `queue-item-not-found`（官方客户端对此做静默收敛，不会弹错误提示）。
   */
  /**
   * B3：后台提问稍后作答后的答案投递。
   * 会话仍在运行：走 B1 插话缓冲，在下一个工具安全边界注入当前回合（不打断任务）；
   * 会话空闲：直接作为新回合执行。确保答案一定进入模型上下文并落盘可见。
   */
  deliverExternalAnswer(sessionId: string, text: string): void {
    const record = this.record(sessionId)
    const trimmed = text.trim()
    if (trimmed.length === 0) return
    if (this.running.get(sessionId) !== undefined && record.running) {
      const messageId = newMessageId()
      this.pushPendingSteer(sessionId, {
        queueId: `steer-${messageId}`,
        messageId,
        text: trimmed,
        blocks: [textBlock(trimmed)],
        images: [],
        createdAt: Date.now(),
      })
      return
    }
    void this.prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text: trimmed }] }).catch((error: unknown) => {
      console.error(`[wexora-server] 后台问答答案投递失败（${sessionId}）：`, error)
    })
  }

  queueSteer(sessionId: string, id: string): { accepted: true } {
    const view = this.queue.list(sessionId)
    const target = view.items.find((item) => item.id === id && item.status === 'pending')
    if (target === undefined) {
      throw new RpcFailure('queue-item-not-found', `queue item "${id}" not found or already started`, { itemId: id })
    }
    const inFlight = this.running.get(sessionId)
    if (inFlight !== undefined) {
      const removed = this.queue.remove(sessionId, id)
      if (!removed) {
        throw new RpcFailure('queue-item-not-found', `queue item "${id}" not found or already started`, { itemId: id })
      }
      const steerImages: Array<{ data: string; mimeType: string }> = []
      for (const attachment of target.attachments ?? []) {
        try {
          const buffer = fs.readFileSync(attachment.path)
          const mimeType = IMAGE_MEDIA_TYPES.has(attachment.mimeType) ? attachment.mimeType : 'image/png'
          steerImages.push({ data: buffer.toString('base64'), mimeType })
        } catch {
          /* 附件文件已不存在：跳过图片块对应的模型输入 */
        }
      }
      this.pushPendingSteer(sessionId, {
        queueId: target.id,
        messageId: target.requestId && target.requestId.length > 0 ? target.requestId : newMessageId(),
        text: target.content,
        blocks: [
          ...(target.attachments ?? []).map((attachment) => ({
            type: 'image' as const,
            attachment: this.attachmentRef(attachment),
          })),
          ...(target.content.length > 0 ? [textBlock(target.content)] : []),
        ],
        images: steerImages,
        ...(target.attachments !== undefined ? { attachments: target.attachments } : {}),
        ...(target.model !== undefined ? { model: target.model } : {}),
        createdAt: Date.now(),
      })
      return { accepted: true }
    }

    // 会话恰好空闲（例如上一轮刚结束）：插队到队首并立即恢复派发执行。
    const ids = [
      target.id,
      ...view.items.filter((item) => item.id !== target.id && item.status === 'pending').map((item) => item.id),
    ]
    this.queue.reorder(sessionId, ids)
    this.queue.resume(sessionId)
    this.publishQueue(sessionId)
    this.dispatchQueue(sessionId)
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
      content: [
        ...(next.attachments ?? []).map((attachment) => ({ type: 'image', attachmentId: attachment.id })),
        ...(next.content.length > 0 ? [{ type: 'text', text: next.content }] : []),
      ],
      ...(next.model === undefined
        ? {}
        : { provider: next.model.provider, model: next.model.model, reasoningEffort: next.model.reasoningEffort }),
    }).catch((error: unknown) => {
      this.activeQueueItem.delete(sessionId)
      this.queue.fail(sessionId, next.id, error instanceof Error ? error.message : String(error))
      this.queue.pause(sessionId, 'turn-failed')
    })
  }

  /**
   * X-11：创建回合检查点——条数（≤10）+ 体积（单份 ≤2MB、累计 ≤3MB）双上限。
   * 超限时优先丢弃最旧消息 / 最旧检查点，避免单会话分片因快照膨胀到几十 MB。
   */
  checkpoint(sessionId: string): { id: string; createdAt: number } {
    const record = this.record(sessionId)
    let llmMessages = structuredClone(record.llmMessages ?? [])
    const singleBudget = 2_000_000
    while (llmMessages.length > 1 && JSON.stringify(llmMessages).length > singleBudget) {
      llmMessages = llmMessages.slice(Math.max(1, Math.floor(llmMessages.length / 2)))
    }
    if (llmMessages.length === 1 && JSON.stringify(llmMessages).length > singleBudget) {
      const only = { ...(llmMessages[0] as LlmMessage) } as LlmMessage & { content?: unknown }
      if (typeof only.content === 'string') only.content = only.content.slice(0, 1_500_000)
      llmMessages = [only]
    }
    const checkpoint: SessionCheckpoint = {
      id: `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      turn: record.turn ?? 0,
      messagesLength: record.messages.length,
      seq: record.seq,
      llmMessages,
      ...(record.historySummary === undefined ? {} : { historySummary: record.historySummary }),
    }
    checkpoint.bytes = JSON.stringify(checkpoint).length
    const totalBudget = 3_000_000
    const next = [...(record.checkpoints ?? []), checkpoint]
    const sumBytes = (list: SessionCheckpoint[]) =>
      list.reduce((sum, item) => sum + (item.bytes ?? JSON.stringify(item.llmMessages).length), 0)
    while (next.length > 1 && (next.length > 10 || sumBytes(next) > totalBudget)) {
      next.shift()
    }
    record.checkpoints = next
    this.dirty.add(sessionId)
    this.persist()
    return { id: checkpoint.id, createdAt: checkpoint.createdAt }
  }

  /** 回滚到某个检查点：事件流与归档同步截断（前端 resync 后一致），恢复消息与 LLM 上下文。 */
  rollback(sessionId: string, checkpointId: string): { restored: true; turn: number } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const checkpoint = (record.checkpoints ?? []).find((item) => item.id === checkpointId)
    if (checkpoint === undefined) {
      throw new RpcFailure('checkpoint-not-found', `checkpoint "${checkpointId}" not found`, { sessionId, checkpointId })
    }
    this.truncateRecordAt(record, checkpoint.seq)
    record.messages = record.messages.slice(0, checkpoint.messagesLength)
    record.llmMessages = structuredClone(checkpoint.llmMessages)
    record.historySummary = checkpoint.historySummary
    record.turn = checkpoint.turn
    record.checkpoints = (record.checkpoints ?? []).filter((item) => item.seq <= checkpoint.seq)
    this.emit(record, 'session/rollback', {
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
    bytes: number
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
        bytes: item.bytes ?? JSON.stringify(item.llmMessages).length,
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
    this.emit(record, 'turn/end', {
      turn,
      reason,
      ...(reason.error !== undefined ? { error: reason.error } : {}),
    })
  }

  /**
   * 记录会话绑定的 Agent 预设。`agentPreset.select` 之前只校验不落地，
   * 会话层读到的仍是创建时的旧值 —— 选择等于没生效。
   */
  /** C-9：预设选定 / 会话带预设创建时触发，由装配层把 permissions 落到会话运行时。 */
  onAgentPresetApplied?: (sessionId: string, presetId: string | undefined) => void

  setAgentPreset(sessionId: string, agentPreset: string | undefined): { agentPreset?: string } {
    const record = this.record(sessionId)
    record.agentPreset = agentPreset
    this.dirty.add(sessionId)
    this.persist()
    this.onAgentPresetApplied?.(sessionId, agentPreset)
    return { ...(agentPreset === undefined ? {} : { agentPreset }) }
  }

  /** 导出会话（P8-03）：markdown / json。 */
  export(sessionId: string, format: 'markdown' | 'json' = 'markdown'): { text: string; filename: string } {
    const record = this.record(sessionId)
    const safeTitle = record.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || record.sessionId
    if (format === 'json') {
      return { text: JSON.stringify(record, null, 2), filename: `${safeTitle}.json` }
    }
    return { text: this.markdownOfRecord(record), filename: `${safeTitle}.md` }
  }

  private markdownOfRecord(record: SessionRecord): string {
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
    return lines.join('\n')
  }

  /** C-14：宿主侧下载面导出（根会话原文 + 可选后代 subagents/<id>.md + 媒体 media/<attachmentId>.<ext>）。 */
  exportBundle(
    sessionId: string,
    options?: { includeDescendants?: boolean; format?: 'zip' | 'md' },
  ): { filename: string; contentType: string; body: Buffer; text: string } {
    const record = this.record(sessionId)
    const rootExport = this.export(sessionId, 'markdown')
    const descendants: SessionRecord[] = []
    if (options?.includeDescendants === true) {
      const walk = (pid: string) => {
        for (const item of this.records) {
          if (item.parentSessionId === pid) {
            descendants.push(item)
            walk(item.sessionId)
          }
        }
      }
      walk(sessionId)
    }
    if (options?.format === 'md') {
      const text = [rootExport.text, ...descendants.map((d) => this.markdownOfRecord(d))].join('\n\n---\n\n')
      return { filename: rootExport.filename, contentType: 'text/markdown; charset=utf-8', body: Buffer.from(text, 'utf8'), text }
    }
    const entries: Array<{ name: string; data: Buffer }> = [
      { name: rootExport.filename, data: Buffer.from(rootExport.text, 'utf8') },
    ]
    for (const child of descendants) {
      entries.push({
        name: `subagents/${child.sessionId}.md`,
        data: Buffer.from(this.markdownOfRecord(child), 'utf8'),
      })
    }
    const seenAttachments = new Set<string>()
    for (const item of [record, ...descendants]) {
      for (const attachment of item.attachments ?? []) {
        if (seenAttachments.has(attachment.id)) continue
        seenAttachments.add(attachment.id)
        try {
          const ext = path.extname(attachment.name || attachment.path) || `.${attachment.mimeType.split('/')[1] || 'bin'}`
          entries.push({ name: `media/${attachment.id}${ext}`, data: fs.readFileSync(attachment.path) })
        } catch {
          /* 附件文件缺失时跳过该媒体文件，不阻断整包导出 */
        }
      }
    }
    return {
      filename: `${rootExport.filename.replace(/\.md$/i, '')}-bundle.zip`,
      contentType: 'application/zip',
      body: buildZip(entries),
      text: rootExport.text,
    }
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

  // ---------------------------------------------------------- messageFeedback 赞踩（官方 Remote 契约）

  /** 返回官方 messageFeedback 业务 union；外层 transport 会再包一层 RpcResult。 */
  messageFeedbackList(sessionId: string): MessageFeedbackResult<{ items: MessageFeedbackItem[] }> {
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return { ok: false, error: { code: 'session-not-found', sessionId } }
    return { ok: true, value: { items: (record.messageFeedback ?? []).map((item) => ({ ...item })) } }
  }

  messageFeedbackPut(request: {
    sessionId: string
    messageId: string
    rating: 'positive' | 'negative'
    note?: string
    ifVersion: string | null
  }): MessageFeedbackResult<MessageFeedbackItem> {
    const sessionId = request.sessionId
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return { ok: false, error: { code: 'session-not-found', sessionId } }
    if (request.note !== undefined) {
      if (request.note.trim().length === 0) return { ok: false, error: { code: 'note-blank' } }
      const actualBytes = Buffer.byteLength(request.note, 'utf8')
      if (actualBytes > MAX_FEEDBACK_NOTE_BYTES) {
        return { ok: false, error: { code: 'note-too-large', maxBytes: MAX_FEEDBACK_NOTE_BYTES, actualBytes } }
      }
    }
    if (request.rating !== 'positive' && request.rating !== 'negative') {
      return { ok: false, error: { code: 'target-not-found', sessionId, messageId: request.messageId } }
    }
    if (!this.hasAssistantFeedbackTarget(record, request.messageId)) {
      return { ok: false, error: { code: 'target-not-found', sessionId, messageId: request.messageId } }
    }
    const items = record.messageFeedback ?? []
    const existing = items.find((item) => item.messageId === request.messageId)
    if (request.ifVersion !== (existing?.version ?? null)) {
      return {
        ok: false,
        error: { code: 'version-conflict', current: existing === undefined ? null : { ...existing } },
      }
    }
    const now = Date.now()
    if (existing !== undefined && existing.rating === request.rating && existing.note === request.note) {
      return { ok: true, value: { ...existing } }
    }
    const next: MessageFeedbackItem = {
      messageId: request.messageId,
      rating: request.rating,
      ...(request.note === undefined ? {} : { note: request.note }),
      version: randomUUID(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    const nextItems = existing === undefined
      ? [...items, next]
      : items.map((item) => (item.messageId === request.messageId ? next : item))
    record.messageFeedback = nextItems
    this.dirty.add(sessionId)
    this.persist()
    return { ok: true, value: { ...next } }
  }

  messageFeedbackDelete(request: {
    sessionId: string
    messageId: string
    ifVersion: string
  }): MessageFeedbackResult<{ absent: true }> {
    const sessionId = request.sessionId
    const record = this.records.find((item) => item.sessionId === sessionId)
    if (record === undefined) return { ok: false, error: { code: 'session-not-found', sessionId } }
    const items = record.messageFeedback ?? []
    const existing = items.find((item) => item.messageId === request.messageId)
    if (existing === undefined) return { ok: true, value: { absent: true } }
    if (request.ifVersion !== existing.version) {
      return { ok: false, error: { code: 'version-conflict', current: { ...existing } } }
    }
    record.messageFeedback = items.filter((item) => item !== existing)
    this.dirty.add(sessionId)
    this.persist()
    return { ok: true, value: { absent: true } }
  }

  private hasAssistantFeedbackTarget(record: SessionRecord, messageId: string): boolean {
    for (const event of this.allEvents(record)) {
      if (event.type !== 'assistant/message' || event.surfaceOp !== 'append') continue
      const message = (event.data as { message?: { id?: unknown; role?: unknown } } | undefined)?.message
      if (message?.role === 'assistant' && message.id === messageId) return true
    }
    return false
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

  /** 重新生成上一轮（P8-05）：连最后一条用户消息本身一起从事件与上下文中截掉再重跑。 */
  regenerate(sessionId: string): { accepted: true } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const all = this.allEvents(record)
    const lastUserEvent = [...all].reverse().find((event) => event.type === 'user/message')
    if (lastUserEvent === undefined) {
      throw new RpcFailure('session-no-history', 'session has no user message to regenerate', { sessionId })
    }
    const text = textFromBlocks((lastUserEvent.data as { content?: unknown } | undefined)?.content)
      || ([...record.messages].reverse().find((m) => m.role === 'user')?.content ?? '').trim()
    if (text.length === 0) throw new RpcFailure('session-no-history', 'last user message has no text', { sessionId })
    this.truncateBeforeUserEvent(record, all, lastUserEvent)
    this.persist()
    void this.prompt(sessionId, {
      mode: 'queue',
      content: [{ type: 'text', text }],
    }).catch((error: unknown) => {
      console.error(`[wexora-server] session "${sessionId}" regenerate 失败：`, error)
    })
    return { accepted: true }
  }

  /**
   * 截断到 `cutoffSeq`（含），同步重写磁盘归档、活跃事件、`record.seq`、
   * 展示消息 `messages` 与模型上下文 `llmMessages`（按 turn 精确截断）。
   */
  private truncateRecordAt(record: SessionRecord, cutoffSeq: number): void {
    const highWaterSeq = record.seq
    const kept = this.allEvents(record).filter((event) => event.seq <= cutoffSeq)
    const { archive, active } = splitArchiveTail(kept)
    fs.rmSync(this.archiveFile(record.sessionId), { force: true })
    if (archive.length > 0) this.writeArchiveLines(record.sessionId, archive)
    record.events = active
    // 保留高水位 seq：回退后紧接着 emit 的 `session/rollback` 会拿到 highWaterSeq + 1，
    // 严格大于此前下发给客户端的所有事件 seq。若退回 cutoffSeq 会复用旧 seq，导致
    // 按 `sinceSeq` 增量拉取的模块（产出扫描、大纲轮询）漏掉回退后的新事件。
    record.seq = Math.max(highWaterSeq, kept.at(-1)?.seq ?? 0)

    const keptUserCount = kept.filter((event) => event.type === 'user/message' && event.surfaceOp === 'append').length
    let seenUsers = 0
    let msgCut = record.messages.length
    for (let i = 0; i < record.messages.length; i += 1) {
      if (record.messages[i]?.role !== 'user') continue
      seenUsers += 1
      if (seenUsers > keptUserCount) {
        msgCut = i
        break
      }
    }
    record.messages = record.messages.slice(0, msgCut)

    let maxTurn = 0
    for (const event of kept) {
      if (event.type !== 'turn/start') continue
      const turn = Number((event.data as { turn?: unknown } | undefined)?.turn ?? 0)
      if (turn > maxTurn) maxTurn = turn
    }
    record.llmMessages = (record.llmMessages ?? []).filter(
      (message) => message.turn === undefined || message.turn <= maxTurn,
    )
    record.turn = maxTurn
    record.running = false
    record.state = 'idle'
    record.stopped = undefined
    this.dirty.add(record.sessionId)
  }

  /** 回退截断后重算上下文占用并重推投影，避免上下文环仍显示回退前的大小。 */
  private refreshContextUsageAfterRollback(record: SessionRecord): void {
    const base = record.contextUsage
    if (base !== undefined) {
      const preserved = (base.breakdown ?? []).filter(
        (item) => item.kind === 'system' || item.kind === 'tools' || item.kind === 'memory',
      )
      const preservedTokens = preserved.reduce((sum, item) => sum + item.tokens, 0)
      const historyTokens =
        estimateMessages(record.llmMessages ?? []) +
        ((record.llmMessages?.length ?? 0) === 0 && record.historySummary !== undefined
          ? estimateTokens(record.historySummary)
          : 0)
      const breakdown = [...preserved, { kind: 'history' as const, tokens: historyTokens }].sort(
        (a, b) => b.tokens - a.tokens,
      )
      record.contextUsage = {
        ...base,
        usedTokens: preservedTokens + historyTokens,
        breakdown,
      }
    }
    const values = this.historyProjections(record).values
    for (const key of ['contextPressure', 'contextBreakdown', 'tokenUsage', 'sessionStats'] as const) {
      if (values[key] === undefined) continue
      eventBus.publishMux('session/projection', {
        type: 'session/projection',
        sessionId: record.sessionId,
        key,
        value: values[key],
        seq: record.seq,
      })
    }
    this.dirty.add(record.sessionId)
  }

  private truncateBeforeUserEvent(record: SessionRecord, all: SessionEvent[], target: SessionEvent): void {
    const index = all.findIndex((event) => event.seq === target.seq)
    let turnStartSeq: number | undefined
    // 从目标 user/message 之前的事件往前找最近的 turn/start，即本轮起点。
    for (let i = (index >= 0 ? index : all.length) - 1; i >= 0; i -= 1) {
      if (all[i]?.type === 'turn/start') {
        turnStartSeq = all[i]!.seq
        break
      }
    }
    this.truncateRecordAt(record, (turnStartSeq ?? target.seq) - 1)
    this.emit(record, 'session/rollback', { seq: record.seq, reason: 'truncate-before-user' })
    this.persist()
  }



  /** 组装 `@文件` 与 `@[会话](dsh-session:...)` 引用上下文（会话引用注入结构化摘要）。 */
  private buildReferenceContext(record: SessionRecord, text: string): string {
    const cwd = record.cwd
    const chunks: string[] = []
    let budget = 32 * 1024

    // 会话引用：`@[label](dsh-session:<base64url>)`（由官方 ui-reference `@` 菜单插入）
    const sessionRe = /@\[[^\]]*\]\(dsh-session:([^)\s]+)\)/g
    const seenSessions = new Set<string>()
    for (const match of text.matchAll(sessionRe)) {
      if (chunks.length >= 12 || budget <= 0) break
      try {
        const id = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as unknown
        if (typeof id !== 'string' || id === record.sessionId || seenSessions.has(id)) continue
        seenSessions.add(id)
        const target = this.records.find((item) => item.sessionId === id)
        if (target === undefined) continue
        const excerpt = buildSessionReferenceExcerpt({
          sessionId: target.sessionId,
          title: target.title,
          cwd: target.cwd,
          historySummary: target.historySummary,
          messages: target.messages,
        })
        if (excerpt.length === 0) continue
        const piece = `\n\n--- 引用历史会话摘要 ---\n${excerpt}`.slice(0, Math.max(0, budget))
        if (piece.length === 0) continue
        chunks.push(piece)
        budget -= piece.length
      } catch {
        // 非法引用编码忽略
      }
    }

    if (cwd.length === 0) return chunks.join('')
    const root = path.resolve(cwd)
    const fileRefs = new Set<string>()
    const quotedRe = /@"([^"\n]+)"/g
    for (const match of text.matchAll(quotedRe)) {
      const value = (match[1] ?? '').trim()
      if (value.length > 0) fileRefs.add(value)
    }
    const bareRe = /(?:^|\s)@([^\s@，。；：、（）()【】\[\]"'`]+)/g
    for (const match of text.matchAll(bareRe)) {
      const value = (match[1] ?? '').replace(/[.,;:!?]+$/g, '').trim()
      if (value.length > 0 && !value.startsWith('dsh-session:')) fileRefs.add(value)
    }

    let count = 0
    for (const ref of fileRefs) {
      if (count >= 8 || budget <= 0) break
      const full = path.resolve(root, ref)
      if (full !== root && !full.startsWith(root + path.sep)) continue
      try {
        if (!fs.existsSync(full)) continue
        const stat = fs.statSync(full)
        const rel = path.relative(root, full).split(path.sep).join('/') || '.'
        if (stat.isDirectory()) {
          const names = fs.readdirSync(full, { withFileTypes: true })
            .slice(0, 80)
            .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
          const piece = `\n\n--- 引用目录 ${rel} ---\n${names.join('\n')}`
          chunks.push(piece)
          budget -= piece.length
          count += 1
          continue
        }
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue
        const fd = fs.openSync(full, 'r')
        try {
          const len = Math.min(stat.size, 32 * 1024, budget)
          const buf = Buffer.alloc(len)
          const read = fs.readSync(fd, buf, 0, len, 0)
          if (buf.subarray(0, Math.min(read, 8192)).includes(0)) continue
          const piece = `\n\n--- 引用文件 ${rel} ---\n${buf.toString('utf8', 0, read)}`
          chunks.push(piece)
          budget -= piece.length
          count += 1
        } finally {
          fs.closeSync(fd)
        }
      } catch {
        // 读取失败跳过单个引用
      }
    }
    return chunks.join('')
  }

  /** 从指定事件 seq 分叉（P8-06）：事件截断，消息/上下文保留到该点。 */
  forkAt(sessionId: string, seq: number): { sessionId: string } {
    const source = this.record(sessionId)
    const sessionId2 = newId()
    const now = Date.now()
    const events = this.allEvents(source).filter((event) => event.seq <= seq)
    // P1-2：分支只继承分叉点之前的 LLM 上下文。原来整段克隆会让分支
    // 「记得」分叉之后发生的事，对比两个方案时结论会被污染。
    const forkTurn = events.reduce((max, event) => {
      const turn = (event.data as { turn?: unknown } | undefined)?.turn
      return typeof turn === 'number' && turn > max ? turn : max
    }, 0)
    const forkTime = events.at(-1)?.time ?? 0
    const inherited = (source.llmMessages ?? []).filter(
      (message) => message.turn === undefined || message.turn <= forkTurn,
    )
    const { archive, active } = splitArchiveTail(events)
    const forked: SessionRecord = {
      ...structuredClone(source),
      sessionId: sessionId2,
      // 导出 Markdown 遍历 record.messages：必须一并截断，不能混入分叉点之后的消息。
      messages: source.messages.filter((message) => message.time <= forkTime),
      events: active,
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
      messageFeedback: undefined,
    }
    if (archive.length > 0) this.writeArchiveLines(sessionId2, archive)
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

  /** 编辑指定（默认最后一条）用户消息并重发（P8-05 + P1 一致性修复）。 */
  editMessage(
    sessionId: string,
    content: string,
    opts?: { messageId?: string; seq?: number },
  ): { accepted: true } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    const text = String(content ?? '').trim()
    if (text.length === 0) throw new RpcFailure('bad-request', 'content is required', { issues: ['content is required'] })
    const all = this.allEvents(record)
    const users = all.filter((event) => event.type === 'user/message')
    let target: SessionEvent | undefined
    if (opts?.messageId !== undefined) {
      target = users.find((event) => (event.data as { id?: unknown } | undefined)?.id === opts.messageId)
    }
    if (target === undefined && opts?.seq !== undefined) {
      target = users.filter((event) => event.seq <= opts.seq!).at(-1)
    }
    if (target === undefined && opts?.messageId === undefined && opts?.seq === undefined) {
      target = users.at(-1)
    }
    if (target === undefined) {
      throw new RpcFailure('session-no-history', 'session has no user message to edit', { sessionId })
    }
    this.truncateBeforeUserEvent(record, all, target)
    void this.prompt(sessionId, {
      mode: 'queue',
      content: [{ type: 'text', text }],
    }).catch((error: unknown) => {
      console.error(`[wexora-server] session "${sessionId}" editMessage 失败：`, error)
    })
    return { accepted: true }
  }

  /** 回滚到指定事件 seq（P8-06）：截断事件 / 消息 / 上下文与归档，保留会话本身。 */
  rollbackToMessage(sessionId: string, seq: number, exclusive = false): { restored: true; seq: number } {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('session-busy', 'session is running', { sessionId })
    if (exclusive) {
      const all = this.allEvents(record)
      const target = all.filter((event) => event.type === 'user/message' && event.seq <= seq).at(-1)
      if (target !== undefined) {
        this.truncateBeforeUserEvent(record, all, target)
        return { restored: true, seq: record.seq }
      }
    }
    this.truncateRecordAt(record, seq)
    this.emit(record, 'session/rollback', { seq: record.seq, reason: 'rollback-to-message' })
    this.persist()
    return { restored: true, seq: record.seq }
  }

  /**
   * A1：统一计算回退截断点（预览与执行共用同一函数，杜绝预览与实际不一致）。
   * exclusive=true 时回退到该用户消息所属回合开始之前（含该 user 消息一起撤掉）。
   */
  private resolveRollbackCutoff(record: SessionRecord, seq: number, exclusive: boolean): {
    cutoffSeq: number
    turn: number
    userPromptPreview: string
  } {
    const all = this.allEvents(record)
    if (exclusive) {
      const target = all.filter((event) => event.type === 'user/message' && event.seq <= seq).at(-1)
      if (target !== undefined) {
        const idx = all.findIndex((event) => event.seq === target.seq)
        let turnStartSeq: number | undefined
        let turn = 0
        for (let i = (idx >= 0 ? idx : all.length) - 1; i >= 0; i -= 1) {
          if (all[i]?.type === 'turn/start') {
            turnStartSeq = all[i]!.seq
            const t = Number((all[i]!.data as { turn?: unknown } | undefined)?.turn ?? 0)
            turn = Number.isFinite(t) ? t : 0
            break
          }
        }
        return {
          cutoffSeq: (turnStartSeq ?? target.seq) - 1,
          turn,
          userPromptPreview: extractUserText(target.data),
        }
      }
    }
    let turn = 0
    for (const event of all) {
      if (event.seq > seq) break
      if (event.type === 'turn/start') {
        const t = Number((event.data as { turn?: unknown } | undefined)?.turn ?? 0)
        if (Number.isFinite(t) && t > turn) turn = t
      }
    }
    return { cutoffSeq: seq, turn, userPromptPreview: '' }
  }

  /** A1：回退前影响预览——会被移除多少轮对话/工具调用，以及按文件快照会恢复/删除哪些文件。 */
  async previewRollback(
    sessionId: string,
    seq: number,
    exclusive = true,
  ): Promise<{
    sessionId: string
    seq: number
    sessionSeq: number
    cutoffSeq: number
    exclusive: boolean
    turn: number
    userPromptPreview: string
    removed: { userMessages: number; assistantMessages: number; toolCalls: number; turns: number }
    removedTurns: RemovedTurnSummary[]
    filesAvailable: boolean
    filesReason?: string
    snapshotTurn?: number
    snapshotRef?: string
    changedFiles: Array<{ path: string; status: 'added' | 'modified' | 'deleted' }>
    artifacts: Array<{ path: string; status: 'added' | 'modified' | 'deleted' }>
  }> {
    const record = this.record(sessionId)
    const all = this.allEvents(record)
    const target = this.resolveRollbackCutoff(record, seq, exclusive)
    const removedEvents = all.filter((event) => event.seq > target.cutoffSeq)
    const removed = {
      userMessages: removedEvents.filter((e) => e.type === 'user/message' && e.surfaceOp === 'append').length,
      assistantMessages: removedEvents.filter((e) => e.type === 'assistant/message' && e.surfaceOp === 'append').length,
      toolCalls: removedEvents.filter((e) => e.type === 'tool/call').length,
      turns: removedEvents.filter((e) => e.type === 'turn/start').length,
    }
    const removedTurns = collectRemovedTurns(all, target.cutoffSeq)

    const base = {
      sessionId,
      seq,
      sessionSeq: record.seq,
      cutoffSeq: target.cutoffSeq,
      exclusive,
      turn: target.turn,
      userPromptPreview: target.userPromptPreview,
      removed,
      removedTurns,
      artifacts: [] as Array<{ path: string; status: 'added' | 'modified' | 'deleted' }>,
    }

    const cwd = record.cwd ?? ''
    if (cwd.length === 0 || !(await isGitRepo(cwd))) {
      return {
        ...base,
        filesAvailable: false,
        filesReason: '当前工作区不是 Git 仓库，无法按文件快照回退，只能选择「仅回退对话」。',
        changedFiles: [],
      }
    }
    const snap = await findSnapshotAtOrBefore(cwd, sessionId, target.turn)
    if (snap === undefined) {
      return {
        ...base,
        filesAvailable: false,
        filesReason: '没有找到该回合之前的文件快照（历史会话创建于快照功能上线前），暂只能回退对话。',
        changedFiles: [],
      }
    }
    const curTree = await currentWorktreeTree(cwd)
    const changes = curTree === null ? [] : await diffTrees(cwd, snap.commit, curTree)
    return {
      ...base,
      filesAvailable: true,
      snapshotTurn: snap.turn,
      snapshotRef: snap.ref,
      changedFiles: changes,
      artifacts: pickArtifactChanges(changes),
    }
  }

  /**
   * A1：三选回退执行——`conversation` 仅回对话 / `files` 仅回文件 / `both` 对话与文件一起回。
   * 两种以上范围时先恢复文件再截断对话：文件恢复若失败则直接报错，对话不被截断，避免半截状态。
   */
  async rollbackScoped(
    sessionId: string,
    seq: number,
    exclusive: boolean,
    mode: 'conversation' | 'files' | 'both',
    expectedSessionSeq?: number,
  ): Promise<{
    restored: true
    mode: 'conversation' | 'files' | 'both'
    seq: number
    turn: number
    files: { restored: string[]; deleted: string[] }
  }> {
    const record = this.record(sessionId)
    if (record.running) throw new RpcFailure('internal', '会话正在运行，请等本轮结束后再回退。', {})
    if (expectedSessionSeq !== undefined && record.seq !== expectedSessionSeq) {
      throw new RpcFailure('internal', '预览后会话出现了新消息或工具事件，请重新打开回退预览确认。', {})
    }
    const target = this.resolveRollbackCutoff(record, seq, exclusive)
    const cwd = record.cwd ?? ''
    const filesResult = { restored: [] as string[], deleted: [] as string[] }

    if (mode === 'files' || mode === 'both') {
      if (cwd.length === 0 || !(await isGitRepo(cwd))) {
        throw new RpcFailure('internal', '当前工作区不是 Git 仓库，无法回退文件。', {})
      }
      const snap = await findSnapshotAtOrBefore(cwd, sessionId, target.turn)
      if (snap === undefined) {
        throw new RpcFailure('internal', '没有找到该回合的文件快照，未执行任何回退。', {})
      }
      const restored = await restoreWorktreeSnapshot(cwd, snap.commit, snap.commit)
      filesResult.restored = restored.restored
      filesResult.deleted = restored.deleted
    }

    if (mode === 'conversation' || mode === 'both') {
      this.truncateRecordAt(record, target.cutoffSeq)
      record.checkpoints = (record.checkpoints ?? []).filter((item) => item.seq <= record.seq)
      this.emit(record, 'session/rollback', { seq: record.seq, reason: `rollback-${mode}`, mode })
      this.refreshContextUsageAfterRollback(record)
      this.persist()
    }

    return {
      restored: true,
      mode,
      seq: record.seq,
      turn: record.turn ?? 0,
      files: filesResult,
    }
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
      content?: Array<{
        type: string
        text?: string
        attachmentId?: string
        mediaType?: string
        data?: string
        name?: string
      }>
      clientTimeZone?: string
      provider?: string
      model?: string
      reasoningEffort?: string
      /** 客户端消息 id（P1-5 队列去重 / 回执对齐）。 */
      requestId?: string
      signal?: AbortSignal
    },
  ): Promise<{ accepted: true; queued?: boolean; position?: number; itemId?: string; steered?: boolean }> {
    const record = this.record(sessionId)
    const parts = Array.isArray(payload.content) ? payload.content : []
    const rawText = parts
      .filter((part) => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => (part as { text: string }).text)
      .join('')

    // 模型输入图片（base64）与用户气泡展示用的持久图片引用同步收集、按附件 id 去重。
    const images: Array<{ data: string; mimeType: string }> = []
    const displayRefs = new Map<string, ImageAttachmentRef>()
    const imageMetaById = new Map<string, { id: string; name: string; mimeType: string; size: number; path: string }>()
    const seenAttachmentIds = new Set<string>()
    const attachMetaToTurn = (meta: { id: string; name: string; mimeType: string; size: number; path: string }, buffer: Buffer): void => {
      const imageMime = IMAGE_MEDIA_TYPES.has(meta.mimeType) ? meta.mimeType : 'image/png'
      if (!seenAttachmentIds.has(meta.id)) {
        seenAttachmentIds.add(meta.id)
        images.push({ data: buffer.toString('base64'), mimeType: imageMime })
        imageMetaById.set(meta.id, meta)
      }
      if (!displayRefs.has(meta.id)) {
        displayRefs.set(meta.id, this.attachmentRef({ ...meta, mimeType: imageMime }, buffer))
      }
    }

    // 1) image 部件：既支持官方内联 base64 `{ mediaType, data, name }`（官方拖拽/粘贴图片的
    //    默认发送格式），也兼容已落盘的 `{ attachmentId }` 引用。
    for (const part of parts) {
      if (part === null || typeof part !== 'object' || part.type !== 'image') continue
      if (typeof part.attachmentId === 'string' && part.attachmentId.length > 0) {
        const attachment = this.attachmentOf(sessionId, part.attachmentId)
        if (attachment === undefined) continue
        try {
          attachMetaToTurn(attachment, fs.readFileSync(attachment.path))
        } catch {
          /* 附件文件缺失：跳过 */
        }
      } else if (typeof part.data === 'string' && part.data.length > 0) {
        const mimeType = normalizeImageMime(part.mediaType)
        if (!IMAGE_MEDIA_TYPES.has(mimeType)) {
          throw new RpcFailure('attachment-error', `unsupported image media type "${String(part.mediaType)}"`, {
            reason: 'UNSUPPORTED_IMAGE_MEDIA_TYPE',
          })
        }
        const saved = this.saveAttachmentBuffer(sessionId, {
          data: part.data,
          mimeType,
          ...(part.name === undefined ? {} : { name: part.name }),
        })
        attachMetaToTurn(saved.meta, saved.buffer)
      }
    }

    // 2) 兼容旧标记 `attachment://<id>`：从展示文本中剥净，转成图片引用与模型图片。
    let textContent = rawText
    for (const match of [...rawText.matchAll(/attachment:\/\/([A-Za-z0-9_-]+)/g)]) {
      const attachment = this.attachmentOf(sessionId, match[1] as string)
      if (attachment === undefined) continue
      try {
        attachMetaToTurn(attachment, fs.readFileSync(attachment.path))
        textContent = textContent.split(match[0]).join('')
      } catch {
        /* 附件文件缺失：保留标记 */
      }
    }
    const content = textContent
    if (content.trim().length === 0 && images.length === 0) {
      throw new RpcFailure('bad-request', 'content is required', { issues: ['content is required'] })
    }
    // 用户气泡按 contentParts 读取 `{ type:'image', attachment }` 与 text 块渲染。
    const userBlocks: UserContentBlock[] = [
      ...[...displayRefs.values()].map((attachment) => ({ type: 'image' as const, attachment })),
      ...(content.trim().length > 0 ? [textBlock(content)] : []),
    ]
    const mode = payload.mode === 'steer' ? 'steer' : 'queue'

    // P1-5：运行中的会话走「下一轮排队」，不阻塞当前回合。排队消息在进入
    // 自己的回合前不会进入当前模型上下文。图片附件一并入队，派发时带回 prompt。
    if (record.running && mode === 'queue') {
      const queueAttachments = [...imageMetaById.values()].map((item) => ({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        path: item.path,
      }))
      const queued = this.enqueue(sessionId, {
        content: textContent,
        requestId: payload.requestId,
        ...(queueAttachments.length > 0 ? { attachments: queueAttachments } : {}),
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

    // B1：Steer 与 Queue 分离——运行中的 `mode:'steer'` 不 abort 当前回合、不抢
    // `this.locks` 另起新回合，而是进入插话缓冲，在当前这批工具全部跑完并回灌
    // `tool` result 后的安全边界注入上下文。当前回合正在跑的工具不受任何打断。
    if (mode === 'steer' && this.running.get(sessionId) !== undefined) {
      const steerAttachments = [...imageMetaById.values()].map((item) => ({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
        path: item.path,
      }))
      const messageId = newMessageId()
      const steerItem: PendingSteerItem = {
        queueId: `steer-${messageId}`,
        messageId,
        text: textContent,
        blocks: userBlocks,
        images,
        ...(steerAttachments.length > 0 ? { attachments: steerAttachments } : {}),
        ...(payload.provider === undefined || payload.model === undefined
          ? {}
          : {
              model: {
                provider: payload.provider,
                model: payload.model,
                ...(payload.reasoningEffort === undefined ? {} : { reasoningEffort: payload.reasoningEffort }),
              },
            }),
        createdAt: Date.now(),
      }
      this.pushPendingSteer(sessionId, steerItem)
      return { accepted: true, steered: true, itemId: steerItem.queueId }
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
      // L-11：流式预算软提醒（95% 只发一次）与流中硬停标记。
      let budgetSoftWarned = false
      let budgetHardStopped = false
      // L-7：整回合只允许一次「上下文超限 → 压缩后重试」。压完还超就说明
      // 不是历史太长，而是单条消息 / 工具结果本身就超限，重试只会烧钱。
      let overflowRetried = false
      // P1-23：供外层 catch 落库（流式抛错时走不到回合收尾的持久化）。
      let turnContext: LlmMessage[] | undefined
      try {
        if (record.title.length === 0) {
          record.title = (content.trim().length > 0 ? content.trim() : images.length > 0 ? '图片消息' : '').slice(0, 40)
          record.titleAuto = true
        }
        record.turn = turn
        record.turnTokens = 0
        this.dirty.add(sessionId)
        // P2-36：回合开始前自动打 git 快照。之前只能手动 git_checkpoint，
        // agent 改乱代码后用户没有「回到回合前」的入口。
        try {
          // A1：等待快照落完 ref 再放行工具执行，保证回合起点快照不被本回合写入污染。
          await Promise.resolve(this.enhancements?.turnCheckpoint?.(sessionId, turn))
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
        // X-8：按子智能体角色裁剪工具描述（compact：描述 ≤120 字、schema 只留顶层 type/required）。
        const isSubagent =
          typeof record.subagentRole === 'string' && record.subagentRole.trim().length > 0
        const rawTools =
          record.toolAllowlist === undefined
            ? allTools
            : allTools.filter((tool) => record.toolAllowlist!.includes(tool.name))
        const tools = describeTools(rawTools, { mode: isSubagent ? 'compact' : 'full' })
        // 模型路由：按本轮输入 / 工具面选择实际模型；未配置时沿用会话选择。
        const routed =
          this.enhancements?.routeSelection?.({
            content,
            tools: tools.map((tool) => tool.name),
            primary: selection,
          }) ?? selection
        const preset = this.enhancements?.agentPreset(sessionId) ?? ''
        let skillPrompt = this.enhancements?.skillsPrompt(content, record.cwd, sessionId) ?? ''
        // X-8：子智能体技能目录退化为「名称 + 一句话」的最多 5 条精简目录。
        if (isSubagent && skillPrompt.length > 0) skillPrompt = compactSkillsForSubagent(skillPrompt)
        // X-9 / X-8：记忆预算随上下文档位联动（normal 900 / warn 500 / critical 200）；
        // 子智能体固定 300 token 且只带 global 记忆。
        const contextLvl = contextLevel(record.contextUsage)
        const memoryBudget = isSubagent ? 300 : contextLvl === 'critical' ? 200 : contextLvl === 'warn' ? 500 : 900
        const memoryPrompt =
          this.enhancements?.memoryPrompt?.(sessionId, content, record.workspaceId, {
            budgetTokens: memoryBudget,
            globalOnly: isSubagent,
          }) ?? ''
        // bot 身份 / 记忆 / 规则（P0）：插在记忆之后、动态环境之前；X-8：子智能体不注入 botPrompt。
        const botPrompt = isSubagent ? '' : (this.enhancements?.botPrompt?.(sessionId) ?? '')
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
          project: pack?.project !== undefined ? parsePromptFile(pack.project) : this.readProjectPrompt(record),
          projectChannel: pack?.project !== undefined ? 'developer' : this.projectChannel(),
          sessionNote: pack?.session ?? record.sessionNote,
        })
        const system = built.system
        // user 通道的内容作为本轮用户消息的前缀注入（不提升权限）。
        const baseUserText = built.user.length > 0 ? `${built.user}\n\n${textContent}` : textContent
        // P1：`@文件` / `@[会话](dsh-session:...)` 引用内容注入（限制在工作区根目录内）。
        const refContext = this.buildReferenceContext(record, textContent)
        const llmUserText = refContext.length > 0 ? `${baseUserText}${refContext}` : baseUserText
        const userMessage = createUserMessage(userBlocks, { kind: 'user' })
        record.messages.push({ role: 'user', content: textContent, time: Date.now() })
        // 跨回合上下文：`session.prompt` 的 wire 只带本轮内容，历史必须由宿主
        // 补。上一轮成功结束时存下的 LlmMessage[] 是带 tool_calls / tool_call_id
        // 的完整形状；超出预算的旧消息交给 LLM 压缩成摘要，再拼本轮输入。
        // P1-1：预算按模型 contextWindow 算，不再只按字符拍阈值。
        // L-3：窗口走用户登记的 (provider, model) 解析，内置目录只作兜底 ——
        // 否则用户把模型改成 1M 窗口后仍按 128K 摘要，设了也没用。
        const window =
          this.enhancements?.modelWindow?.(routed.provider, routed.model) ??
          modelContextWindow(routed.model, BUILTIN_PROVIDERS)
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
          memory: memoryPrompt,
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
        // X-6：上一个有工具调用步骤的工具名（LLM 用量归因可选项）。
        let lastToolForUsage: string | undefined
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
          // L-11：每个 step 开始前检查预设 `limits.maxCostUsd`（不再只在回合开头查）。
          const presetMaxCostNow = presetConfig?.limits?.maxCostUsd
          if (presetMaxCostNow !== undefined && (record.totalCost ?? 0) >= presetMaxCostNow) {
            budgetHardStopped = true
            turnFailure = {
              kind: 'error',
              code: 'BUDGET_EXCEEDED',
              message: `Agent 预设累计成本已达上限 $${presetMaxCostNow}`,
            }
            this.emit(record, 'step/end', { turn, step })
            break
          }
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
                // X-1：摘要必须同步写回持久字段并落盘；之前只改局部变量且回合收尾
                // 落 llmMessages 时 slice(1) 剥掉 system 摘要，导致旧消息裁了、摘要也丢了。
                record.historySummary = summary
                record.lastCompact = {
                  at: Date.now(),
                  before,
                  after: prepared.kept.length,
                  summaryChars: summary.length,
                }
                this.dirty.add(sessionId)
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
                // X-5：回合内压缩后立刻重算上下文占用。此前 `contextUsage` 只在
                // 回合收尾时更新一次，于是「压缩已把 60K 降到 8K」这件事在 UI 上
                // 要等到本回合结束才看得见——用户看到的是「一直爆」，实际早已降下来。
                this.publishUsageProjections(record)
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
          const readSemaphore = createSemaphore(effectiveMaxParallelTools())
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
            let toolOutput: unknown
            let lastCode: string | undefined
            const decision = retryDecision(call.name, undefined)
            for (let attempt = 0; attempt < decision.maxAttempts; attempt += 1) {
              if (controller.signal.aborted) {
                return { call, callEvent, toolContent: '工具已取消', isError: true }
              }
              const startedAt = Date.now()
              try {
                const result = await runWithToolSignal(
                  controller.signal,
                  () => this.enhancements!.tools.run(sessionId, call.name, parseArguments(call.arguments)),
                  call.id,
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
                toolOutput = result.output
              } catch (error) {
                isError = true
                toolContent = error instanceof Error ? error.message : String(error)
                lastCode = 'TOOL_FAILED'
              }
              recordToolCall(call.name, {
                durationMs: Date.now() - startedAt,
                isError,
                ...(lastCode !== undefined ? { code: lastCode } : {}),
                resultChars: toolContent.length,
                resultTokens: estimateTokens(toolContent),
                sessionId,
                turn,
                step,
              })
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
            return {
              call,
              callEvent,
              toolContent,
              isError,
              ...(toolOutput === undefined ? {} : { output: redactValue(toolOutput) }),
              ...(image === undefined ? {} : { image }),
            }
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
            // L-2：请求级输出上限只解析一次（会话内每一步复用同一个 route）。
            const maxOut = this.maxOutputTokens(routed.provider, routed.model)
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
              ...(this.thinkingBudget('chat') === undefined ? {} : { thinkingBudget: this.thinkingBudget('chat') }),
              // L-2：此前只有 Anthropic 传 max_tokens，其余六条协议全靠上游默认 ——
              // 于是设置里的 defaultMaxTokens / 目录里的 CatalogModel.maxTokens
              // 都是死配置，标题生成这种 16 字任务也按满额计。
              ...(maxOut === undefined ? {} : { maxOutputTokens: maxOut }),
              // P1-5：Responses 协议用会话 id 作为缓存键，同一会话复用前缀缓存。
              cacheKey: sessionId,
              jsonMode: isJsonMode(sessionId),
            })) {
              if (chunk.type === 'usage') {
                const usage = chunk.usage as Record<string, unknown>
                // P1-4：累计官方 tokenUsage 投影字段（点亮 StatsLine 输入/输出与缓存命中率）。
                const numField = (...keys: string[]): number => {
                  for (const key of keys) {
                    const v = usage[key]
                    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
                  }
                  return 0
                }
                const rawInput = numField('input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens')
                const cacheRead = numField('cache_read_input_tokens', 'cache_read_tokens', 'cacheReadTokens', 'cached_tokens')
                const cacheWrite = numField('cache_creation_input_tokens', 'cache_write_tokens', 'cacheWriteTokens')
                const outTokens = numField('output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens')
                // X-4：回合预算/配额必须按「输入 + 输出」计。
                //
                // 旧实现只累加 output：一个输入 40K、输出 800 的回合在预算表里
                // 记成 800 —— 而真正烧钱的是那 40K 输入。于是
                // `MAX_TURN_TOKENS` / 会话预算 / 成本配额全部失真，越长的对话
                // 越"便宜"。`cacheRead` 也算输入（它确实过了网）。
                const input = rawInput > 0 ? rawInput : cacheRead + cacheWrite
                turnTokens += input + outTokens
                record.turnTokens = (record.turnTokens ?? 0) + input + outTokens
                record.totalTokens = (record.totalTokens ?? 0) + input + outTokens
                if (rawInput > 0 || outTokens > 0 || cacheRead > 0) {
                  const prevUsage = record.tokenUsage ?? {
                    uncachedInputTokens: 0,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                  }
                  record.tokenUsage = {
                    uncachedInputTokens: prevUsage.uncachedInputTokens + Math.max(0, rawInput - cacheRead - cacheWrite),
                    cacheReadTokens: prevUsage.cacheReadTokens + cacheRead,
                    cacheWriteTokens: prevUsage.cacheWriteTokens + cacheWrite,
                    outputTokens: prevUsage.outputTokens + outTokens,
                  }
                }
                // 附带成本估算（未收录模型为 0）；UI / 审计可读 usage.cost。
                const costEstimate = estimateCost(routed.provider, routed.model, usage)
                const cost = costEstimate.total
                chunk.usage = { ...usage, cost: costEstimate }
                if (Number.isFinite(cost)) {
                  turnCost += cost
                  record.totalCost = (record.totalCost ?? 0) + cost
                }
                recordUsage({
                  sessionId,
                  provider: routed.provider,
                  model: routed.model,
                  usage,
                  turn,
                  step,
                  ...(lastToolForUsage !== undefined ? { tool: lastToolForUsage } : {}),
                })
                // L-11：流式预算硬停——usage chunk 一到就检查累计成本 / token，
                // 95% 发一次软提醒，达到 100% 立即在循环内中止，不等本步流结束。
                const bCost = record.budgetCost !== undefined && record.budgetCost > 0 ? record.budgetCost : undefined
                const bTokens = record.budgetTokens !== undefined && record.budgetTokens > 0 ? record.budgetTokens : undefined
                if (bCost !== undefined || bTokens !== undefined) {
                  const softHit =
                    (bCost !== undefined && turnCost >= bCost * 0.95) ||
                    (bTokens !== undefined && turnTokens >= bTokens * 0.95)
                  const overCost = bCost !== undefined && turnCost >= bCost
                  const overTokens = bTokens !== undefined && turnTokens >= bTokens
                  if (!budgetSoftWarned && softHit) {
                    budgetSoftWarned = true
                    this.emit(
                      record,
                      'assistant/chunk',
                      {
                        turn,
                        step,
                        budgetSoftWarn: true,
                        chunk: {
                          type: 'text-delta',
                          index: 0,
                          text: '\n\n（预算提醒：本轮预算已使用超过 95%，即将达到上限（budget-soft-warn）。）',
                        },
                      },
                      { surfaceOp: 'append' },
                    )
                  }
                  if (overCost || overTokens) {
                    budgetHardStopped = true
                    turnFailure = {
                      kind: 'error',
                      code: 'BUDGET_EXCEEDED',
                      message: overCost
                        ? `本轮成本 $${turnCost.toFixed(6)} 已达预算 $${bCost?.toFixed(4)}`
                        : `本轮 token ${turnTokens} 已达预算 ${bTokens}`,
                    }
                    controller.abort()
                    break
                  }
                }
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
              if (budgetHardStopped) {
                // L-11：预算硬停主动 abort 触发的流异常在此吞掉，统一走下方 turnFailure 收尾（保留正文 + BUDGET_EXCEEDED）。
              } else {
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
          }
          modelMs += Date.now() - modelStartedAt

          // 块按 index 排序，既去重又保持流内顺序。
          const blocks = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block)

          // 上游报错 / 中止：不再执行任何工具（参数可能只到一半），把已收到的
          // 块落成一条 assistant/message 供转录，然后直接收束回合。
          // L-7：上下文超限 → 就地压缩后重试一次。
          //
          // 旧行为：上游用 400 表达「prompt 太长」，`classifyFailure()` 已经
          // 把它归成 CONTEXT_OVERFLOW，但 `runWithRetry()` 把 code 写成
          // `http-400`，语义丢失 → 这里永远走到「报错给用户」分支。
          // 长对话在跑了十几步后必撞这堵墙，而正确动作只有一个：压完再试。
          if (turnFailure?.kind === 'error' && isContextOverflow(turnFailure.code) && overflowRetried === false) {
            overflowRetried = true
            // 这一步的半截产物（通常是空的）不进上下文，也不发给用户。
            byIndex.clear()
            chunkSeqs.length = 0
            turnFailure = undefined
            const budget = Math.max(
              1_000,
              Math.floor(compactAt * 0.5) - estimateTokens(system) - estimateTools(tools),
            )
            const prepared = prepareHistory(llmMessages, { maxTokens: budget })
            if (prepared.dropped.length > 0) {
              let summary = historySummary
              if (this.enhancements?.summarize !== undefined) {
                try {
                  const next = (await this.enhancements.summarize(sessionId, prepared.dropped)).trim()
                  if (next.length > 0) summary = next.slice(0, 2_000)
                } catch (error) {
                  console.warn('[wexora-server] 上下文超限压缩失败，保留旧摘要：', error)
                }
              }
              historySummary = summary
              record.historySummary = summary
              record.lastCompact = {
                at: Date.now(),
                before: llmMessages.length,
                after: prepared.kept.length,
                summaryChars: summary.length,
              }
              llmMessages.splice(
                0,
                llmMessages.length,
                ...(summary.length > 0 ? [{ role: 'system', content: `# 历史摘要\n${summary}` }] : []),
                ...prepared.kept,
              )
              this.dirty.add(sessionId)
              this.emit(record, 'session/compact', {
                turn,
                step,
                before: record.lastCompact.before,
                after: prepared.kept.length,
                dropped: prepared.dropped.length,
                summaryChars: summary.length,
                automatic: true,
              })
              this.publishUsageProjections(record)
            }
            // 配平 step/end（这一步没有产出 assistant 消息，但 step/start 已发）。
            this.emit(record, 'step/end', { turn, step })
            continue
          }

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
            this.emit(
              record,
              'assistant/message',
              {
                turn,
                step,
                message: failureMessage,
                // 官方 finalNode 只在 event.data.interrupted === true 时置 interrupted，
                // 否则被停止的回合在官方和自绘过程组里都会显示成「已完成」。
                ...(turnFailure.kind === 'aborted' ? { interrupted: true } : {}),
              },
              { surfaceOp: 'append', sourceEventSeqs: chunkSeqs },
            )
            // C-4：正常收到 finish{aborted} 的路径不进 catch：把已输出的半截正文补进
            // llmMessages（不带半截 tool_calls，带 interrupted:true 锚点），下一轮模型能看到用户刚看到的回复。
            const partialContextText = blocks
              .filter((block) => block.type === 'text')
              .map((block) => block.text)
              .join('')
            if (partialContextText.trim().length > 0) {
              llmMessages.push({ role: 'assistant', turn, content: partialContextText, interrupted: true })
            }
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
          const toolResults = await mapLimit(toolCalls, effectiveMaxParallelTools(), startTool)
          if (toolCalls.length > 0) lastToolForUsage = toolCalls[toolCalls.length - 1]?.name ?? lastToolForUsage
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
              callName: result.call.name,
              message: resultMessage,
              ...(result.output === undefined ? {} : { output: result.output }),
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

          // B1：插话安全注入边界。此刻本批全部 tool result 已进入 llmMessages（满足
          // OpenAI/Anthropic tool_call 配对约束），正在跑的命令也已自然结束；把插话
          // 作为 user 消息注入并立即进入下一次模型请求（跳过预算/计划自动续跑提示，
          // 让模型最先看到用户的话）。无工具调用的最终答复步同样经过这里，不会漏话。
          if (turnFailure === undefined && !controller.signal.aborted && this.hasPendingSteers(sessionId)) {
            this.drainPendingSteers(record, turn, llmMessages)
            continue
          }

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
            if (turnFailure === undefined && planNudges < 3 && this.enhancements?.planYieldTurn?.(sessionId) !== true) {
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
        // 摘要单独存 `historySummary` 并确保写回 record，不混进 llmMessages，
        // 避免下一轮既拼一份「# 历史摘要」system、又重复携带同一份摘要。
        const first = llmMessages[0]
        const withoutSummary =
          first?.role === 'system' && first.content.startsWith('# 历史摘要')
            ? llmMessages.slice(1)
            : llmMessages
        if (historySummary.trim().length > 0) {
          record.historySummary = historySummary
        }
        if (turnFailure === undefined) {
          // 图片块只在本轮上下文里用；落库时去掉 base64，避免会话文件被
          // 8MB 级别的图片撑爆（下一轮模型已经“看过”这张图，不需要再带）。
          record.llmMessages = prepareHistory(
            withoutSummary.map((message) =>
              message.images === undefined ? message : { ...message, images: undefined },
            ),
          ).kept
        } else {
          // P1-23：失败 / 中止的回合也要落库，否则用户回复「继续」时模型
          // 不知道刚才在做什么。去掉半截 tool_calls 与孤儿 tool 结果，
          // 避免上游协议错误。
          record.llmMessages = prepareHistory(
            sanitizeFailedHistory(withoutSummary).map((message) =>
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
        const timingEntry = {
          modelMs,
          toolMs,
          totalMs: Date.now() - turnStartedAt,
          steps: stepCount,
          costUsd: Math.round(turnCost * 1_000_000) / 1_000_000,
          turn,
        }
        record.turnTiming = timingEntry
        const allTimings: NonNullable<SessionRecord['turnTimings']> = {
          ...(record.turnTimings ?? {}),
          [String(turn)]: timingEntry,
        }
        const keepKeys = Object.keys(allTimings).sort((a, b) => Number(a) - Number(b)).slice(-50)
        record.turnTimings = Object.fromEntries(keepKeys.map((k) => [k, allTimings[k]!]))
        this.publishUsageProjections(record, {
          system,
          memory: memoryPrompt,
          tools,
          modelMs,
          toolMs,
          stepCount,
          model: routed.model,
        })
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
        // A-1：token 预算按整回合累计一次性提交（每个回合只调一次，不按 step 重复记）。
        // 失败 / 中断回合也烧了 token，同样计入预算。
        if (this.enhancements?.goalTokens !== undefined) {
          try {
            this.enhancements.goalTokens(sessionId, turnTokens)
          } catch (error) {
            console.warn('[wexora-server] goal token 记账失败：', error)
          }
        }
        // 目标循环：回合成功结束后，若目标仍 active 且未到轮次上限，
        // 自动发起下一轮。用 setImmediate 让当前锁先释放，避免自锁。
        if (turnFailure === undefined) {
          const nextPrompt = this.enhancements?.goalLoop?.(sessionId)
          if (nextPrompt !== undefined) {
            setImmediate(() => {
              // A-1：队列在入队前被暂停（如上一回合失败触发 queue.pause）→ 归还预留轮次号，不空烧。
              if (this.queue.isPaused(sessionId)) {
                this.enhancements?.goalRoundRollback?.(sessionId)
                return
              }
              void this.prompt(sessionId, {
                mode: 'queue',
                content: [{ type: 'text', text: nextPrompt }],
              }).catch((error: unknown) => {
                console.error(`[wexora-server] 目标循环下一轮失败：`, error)
                try {
                  this.enhancements?.goalRoundRollback?.(sessionId)
                } catch {
                  /* 回滚失败不影响原错误路径 */
                }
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
        const failureCode = turnFailure !== undefined && 'code' in turnFailure ? turnFailure.code : undefined
        const failureMessage = turnFailure !== undefined && 'message' in turnFailure ? turnFailure.message : undefined
        const budgetAborted = budgetHardStopped && failureCode === 'BUDGET_EXCEEDED'
        const aborted = budgetAborted ? false : controller.signal.aborted
        const message = failureMessage ?? (error instanceof Error ? error.message : String(error))
        this.emitTurnEnd(
          record,
          turn,
          aborted
            ? { kind: 'aborted', reason: message }
            : { kind: 'error', error: { message, code: budgetAborted ? 'BUDGET_EXCEEDED' : (failureCode ?? 'MODEL_FAILED') } },
        )
        record.running = false
        record.state = aborted ? 'idle' : 'error'
        recordError(aborted ? 'turn-aborted' : 'turn-exception')
        // P1-23：流式抛错时走不到回合收尾，这里补落上下文，让用户回复
        // 「继续」时模型知道刚才在做什么。
        if (turnContext !== undefined) {
          const first = turnContext[0]
          const withoutSummary =
            first?.role === 'system' && first.content.startsWith('# 历史摘要')
              ? turnContext.slice(1)
              : turnContext
          record.llmMessages = prepareHistory(
            sanitizeFailedHistory(withoutSummary).map((message) =>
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
        // B1：未来得及在边界注入的插话转回普通队列（停止时因 queue 已 pause 留在
        // QueueDock；自然结束时由下方 dispatchQueue 立即接着执行）。
        this.requeueLeftoverSteers(sessionId)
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

    // B1：运行中的 steer 已在上方转入插话缓冲，走到这里说明会话当前不在运行，
    // mode==='steer' 直接作为普通新回合执行（空闲降级语义），不再 abort 任何在途任务。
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
      const routedTitle = this.titleRouteProvider?.() ?? selection
      const maxOutputTokens = 64
      const timeoutMs = 15_000
      const purpose = 'session-title'
      // L-8：辅助标题调用留痕（路由 / 输入字节 / 输出上限），可审计路由是否生效。
      this.emit(record, 'session/title-llm-request', {
        route: { provider: routedTitle.provider, model: routedTitle.model },
        inputBytes: Buffer.byteLength(text, 'utf8'),
        maxOutputTokens,
        timeoutMs,
        purpose,
      })
      this.dirty.add(sessionId)
      const generated = await this.titleGenerator?.({
        sessionId,
        text,
        provider: routedTitle.provider,
        model: routedTitle.model,
        maxOutputTokens,
        timeoutMs,
        purpose,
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
  const guidance = buildCapabilityGuidance(tools)
  return guidance.length > 0 ? `${lines.join('\n')}\n\n${guidance}` : lines.join('\n')
}
const MAX_SESSION_EVENTS = 4000
/** 历史分页计数的消息事件类型（对齐 dsh-host-apiproxy `paginate`）。 */
const HISTORY_MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/** 系统提示版本：回合事件 / 审计用；改系统提示时递增。 */
export const SYSTEM_PROMPT_VERSION = 'wexora-2026.12.25.1'

/**
 * 同一步里最多并行执行多少个工具（读 / 网络 / meta）。
 *
 * P1-8：可配置。默认 4；`WEXORA_MAX_PARALLEL_TOOLS` 调到 1–16。
 * IO 密集任务（批量 web_fetch / search）提高上限能明显缩短墙钟时间，
 * 写 / 执行类工具仍然串行（见 startTool 的写链）。
 */
const MAX_PARALLEL_TOOLS_DEFAULT = (() => {
  const raw = Number(process.env.WEXORA_MAX_PARALLEL_TOOLS)
  if (!Number.isFinite(raw) || raw < 1) return 10
  return Math.min(16, Math.floor(raw))
})()

let maxParallelToolsProvider: (() => number | undefined) | undefined

/** C-10：`agent-tools.maxParallel`（1–16，默认 10）热读提供方，由 index.ts 注入 settings。 */
export function setMaxParallelToolsProvider(fn: (() => number | undefined) | undefined): void {
  maxParallelToolsProvider = fn
}

export function effectiveMaxParallelTools(): number {
  const raw = maxParallelToolsProvider?.()
  const value = raw !== undefined && Number.isFinite(raw) ? raw : MAX_PARALLEL_TOOLS_DEFAULT
  return Math.max(1, Math.min(16, Math.floor(value)))
}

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
      // C-4：保留 tool_calls 声明，未收到结果的调用立即补 TOOL_OUTCOME_UNKNOWN 结果
      // （read/meta 文案提示可安全重试，写/执行提示先核实状态），避免模型重复执行写操作。
      out.push(message)
      for (const call of message.tool_calls!) {
        if (!resultIds.has(call.id)) {
          out.push({
            role: 'tool',
            tool_call_id: call.id,
            content: toolOutcomeUnknownText(call.function.name, permissionOf(call.function.name)?.category),
            ...(message.turn === undefined ? {} : { turn: message.turn }),
          })
        }
      }
      continue
    }
    out.push(message)
  }
  return out
}

/** X-8：子智能体技能目录退化为最多 5 条「名称 + 一句话」短目录。 */
function compactSkillsForSubagent(full: string): string {
  const lines = full
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('-') || /^\d+[.)]\s/.test(line))
    .slice(0, 5)
    .map((line) => (line.length > 120 ? `${line.slice(0, 119)}…` : line))
  if (lines.length === 0) {
    const fallback = full
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
      .slice(0, 5)
      .map((line) => line.slice(0, 100))
    return fallback.length === 0 ? '' : `# 可用技能（精简目录）\n${fallback.map((l) => `- ${l}`).join('\n')}`
  }
  return `# 可用技能（精简目录）\n${lines.join('\n')}`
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

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function normalizeImageMime(value: string | undefined): string {
  const lower = String(value ?? '').toLowerCase()
  if (lower === 'image/jpg') return 'image/jpeg'
  return lower.length > 0 ? lower : 'application/octet-stream'
}

/** 从图片二进制头解析宽高（PNG / JPEG / GIF / WebP），失败退回 1×1 正整数。 */
function imageDimensions(buf: Buffer, mimeType: string): { width: number; height: number } {
  try {
    if (mimeType === 'image/png' && buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
      return { width: Math.max(1, buf.readUInt32BE(16)), height: Math.max(1, buf.readUInt32BE(20)) }
    }
    if (mimeType === 'image/gif' && buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
      return { width: Math.max(1, buf.readUInt16LE(6)), height: Math.max(1, buf.readUInt16LE(8)) }
    }
    if (mimeType === 'image/jpeg' && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset += 1
          continue
        }
        const marker = buf[offset + 1]!
        if (marker === 0xff) {
          offset += 1
          continue
        }
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2
          continue
        }
        const length = buf.readUInt16BE(offset + 2)
        if (length < 2) break
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return {
            height: Math.max(1, buf.readUInt16BE(offset + 5)),
            width: Math.max(1, buf.readUInt16BE(offset + 7)),
          }
        }
        offset += 2 + length
      }
    }
    if (mimeType === 'image/webp' && buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buf.toString('ascii', 12, 16)
      if (chunk === 'VP8X') {
        return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      }
      if (chunk === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
      }
    }
  } catch {
    /* 头部不完整时退回默认值 */
  }
  return { width: 1, height: 1 }
}

/** 把完整事件序列切成「归档前缀 + 活跃尾部」，两段内部 seq 均严格连续。 */
function splitArchiveTail(events: readonly SessionEvent[]): { archive: SessionEvent[]; active: SessionEvent[] } {
  if (events.length <= MAX_SESSION_EVENTS) return { archive: [], active: events.map((event) => structuredClone(event)) }
  const cut = events.length - MAX_SESSION_EVENTS
  return {
    archive: events.slice(0, cut).map((event) => structuredClone(event)),
    active: events.slice(cut).map((event) => structuredClone(event)),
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

/** A1：快照 ref 用的会话标签片段（与 index.ts 回合快照命名保持一致）。 */
export function sessionSnapshotPrefix(sessionId: string): string {
  return `s-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}`
}

function extractUserText(data: unknown): string {
  const obj = asRecord(data)
  if (obj === undefined) return ''
  const direct = textFromBlocks(obj.content)
  if (direct.length > 0) return direct.slice(0, 240)
  const msg = asRecord(obj.message)
  if (msg !== undefined) return textFromBlocks(msg.content).slice(0, 240)
  if (typeof obj.text === 'string') return obj.text.slice(0, 240)
  return ''
}

/** 查找回合号 `<= turn` 的最近一个会话文件快照（无则 undefined）。 */
async function findSnapshotAtOrBefore(cwd: string, sessionId: string, turn: number): Promise<{ turn: number; ref: string; commit: string } | undefined> {
  const list = await listTurnSnapshots(cwd, sessionSnapshotPrefix(sessionId))
  let found: { turn: number; ref: string; commit: string } | undefined
  for (const item of list) {
    if (item.turn <= turn) found = item
  }
  return found
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseArgsRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value)) ?? {}
    } catch {
      return {}
    }
  }
  return asRecord(value) ?? {}
}

function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const item of content) {
    const obj = asRecord(item)
    if (obj === undefined) continue
    if (typeof obj.text === 'string' && (obj.type === 'text' || obj.type === undefined)) out.push(obj.text)
    else if (Array.isArray(obj.content)) out.push(textFromBlocks(obj.content))
  }
  return out.filter((part) => part.length > 0).join('\n')
}

function resultTextFromData(data: Record<string, unknown>): string {
  const direct = asRecord(data.message)
  if (direct !== undefined) {
    const text = textFromBlocks(direct.content)
    if (text.length > 0) return text
  }
  return textFromBlocks(data.content)
}

interface DiffHunkShape {
  path: string
  oldText: string | null
  newText: string
}

/** 把 unified diff（`--- before` / `+++ after` 或标准头）解析成 DiffBlock 的 DiffHunk[]。 */
function parseUnifiedDiffHunks(diffText: string, filePath: string): DiffHunkShape[] {
  if (diffText.trim().length === 0) return []
  const hunks: string[][] = []
  let current: string[] | undefined
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      if (!/^@@\s+-\d/.test(line)) continue
      if (current !== undefined) hunks.push(current)
      current = []
      continue
    }
    if (current === undefined) continue
    if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('\\')) continue
    if (line.startsWith(' ') || line.startsWith('-') || line.startsWith('+') || line === '') {
      current.push(line === '' ? ' ' : line)
    }
  }
  if (current !== undefined) hunks.push(current)
  const oldParts: string[] = []
  const newParts: string[] = []
  for (const hunk of hunks) {
    const oldLines: string[] = []
    const newLines: string[] = []
    for (const line of hunk) {
      if (line.startsWith('-')) oldLines.push(line.slice(1))
      else if (line.startsWith('+')) newLines.push(line.slice(1))
      else {
        const text = line.slice(1)
        oldLines.push(text)
        newLines.push(text)
      }
    }
    oldParts.push(oldLines.join('\n'))
    newParts.push(newLines.join('\n'))
  }
  if (oldParts.length === 0) return []
  return [
    {
      path: filePath,
      oldText: oldParts.join('\n…\n'),
      newText: newParts.join('\n…\n'),
    },
  ]
}

function contextBreakdownProjection(usage: ContextUsage): {
  systemTokens: number
  toolsTokens: number
  messageTokens: number
} {
  let systemTokens = 0
  let toolsTokens = 0
  let messageTokens = 0
  for (const item of usage.breakdown ?? []) {
    if (item.kind === 'system' || item.kind === 'memory') systemTokens += item.tokens
    else if (item.kind === 'tools') toolsTokens += item.tokens
    else messageTokens += item.tokens
  }
  return { systemTokens, toolsTokens, messageTokens }
}

/**
 * 计算工具事件的官方展示视图（`toolEventViewSchema`）：
 * `{ for: 'call' | 'result', view: { card: 'terminal' | 'diff' | 'web' | 'search', ... } }`。
 * 前端官方 `GenericToolCard` 会据此直接渲染 TerminalBlock / DiffBlock / WebBlock / SearchBlock。
 */
function toolViewOfEvent(event: SessionEvent): { for: 'call' | 'result'; view: Record<string, unknown> } | undefined {
  if (event.type !== 'tool/call' && event.type !== 'tool/result') return undefined
  const data = asRecord(event.data)
  if (data === undefined) return undefined

  if (event.type === 'tool/call') {
    const name = typeof data.name === 'string' ? data.name : ''
    const args = parseArgsRecord(data.arguments)
    if (name === 'run_command') {
      const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : ''
      if (command.length === 0) return undefined
      return {
        for: 'call',
        view: {
          card: 'terminal',
          title: command,
          ...(typeof args.cwd === 'string' && args.cwd.length > 0 ? { cwd: args.cwd } : {}),
          ...(typeof args.description === 'string' && args.description.length > 0 ? { description: args.description } : {}),
        },
      }
    }
    return undefined
  }

  const name = typeof data.callName === 'string' ? data.callName : ''
  const out = asRecord(data.output)
  const failed = data.error !== undefined
  const text = resultTextFromData(data)

  if (name === 'run_command' && out !== undefined) {
    const stdout = typeof out.stdout === 'string' ? out.stdout : ''
    const stderr = typeof out.stderr === 'string' ? out.stderr : ''
    const combined = stderr.length > 0 ? (stdout.length > 0 ? `${stdout}\n${stderr}` : stderr) : stdout
    const command = typeof out.command === 'string' ? out.command : ''
    const exitCode = typeof out.exit_code === 'number' ? out.exit_code : undefined
    return {
      for: 'result',
      view: {
        card: 'terminal',
        ...(command.length > 0 ? { title: command } : {}),
        output: combined.length > 0 ? combined : text,
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    }
  }

  if (!failed && (name === 'write_file' || name === 'edit_file' || name === 'apply_patch') && out !== undefined) {
    const hunks: DiffHunkShape[] = []
    if (typeof out.diff === 'string') {
      const p = typeof out.path === 'string' && out.path.length > 0 ? out.path : 'file'
      hunks.push(...parseUnifiedDiffHunks(out.diff, p))
    }
    if (Array.isArray(out.diffs)) {
      const files = Array.isArray(out.files) ? out.files.map((f) => asRecord(f)?.path).filter((p): p is string => typeof p === 'string') : []
      out.diffs.forEach((d, idx) => {
        if (typeof d !== 'string') return
        hunks.push(...parseUnifiedDiffHunks(d, files[idx] ?? files[0] ?? 'file'))
      })
    }
    if (hunks.length > 0) return { for: 'result', view: { card: 'diff', diffs: hunks } }
  }

  if (!failed && name === 'web_search') {
    const sources: Array<{ url: string; title?: string; snippet?: string }> = []
    if (Array.isArray(out?.results)) {
      for (const item of out.results) {
        const obj = asRecord(item)
        if (obj === undefined || typeof obj.url !== 'string' || obj.url.length === 0) continue
        sources.push({
          url: obj.url,
          ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
          ...(typeof obj.snippet === 'string' ? { snippet: obj.snippet } : {}),
        })
      }
    }
    if (sources.length === 0 && text.length > 0) {
      // 兜底解析 `1. 标题\n   url\n   摘要` 文本格式
      const blocks = text.split(/\n(?=\d+\.\s)/).slice(1)
      for (const block of blocks) {
        const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
        const title = lines[0]?.replace(/^\d+\.\s*/, '') ?? ''
        const url = lines.find((l) => /^https?:\/\//i.test(l)) ?? ''
        if (url.length === 0) continue
        const snippet = lines.filter((l) => l !== url).slice(1).join(' ')
        sources.push({ url, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}) })
      }
    }
    if (sources.length > 0) {
      return {
        for: 'result',
        view: { card: 'web', kind: 'search', sources: sources.slice(0, 20), truncated: false },
      }
    }
  }

  if (!failed && name === 'web_fetch' && out !== undefined) {
    const url = typeof out.url === 'string' ? out.url : ''
    if (url.length > 0) {
      const statusCode = typeof out.statusCode === 'number' ? out.statusCode : typeof out.status === 'number' ? out.status : undefined
      return {
        for: 'result',
        view: {
          card: 'web',
          kind: 'fetch',
          url,
          ...(statusCode !== undefined ? { statusCode } : {}),
          truncated: out.truncated === true,
        },
      }
    }
  }

  if (!failed && name === 'search_text' && out !== undefined && Array.isArray(out.results)) {
    const grouped = new Map<string, Array<{ lineNumber: number; line: string }>>()
    for (const item of out.results) {
      const obj = asRecord(item)
      if (obj === undefined || typeof obj.path !== 'string') continue
      const list = grouped.get(obj.path) ?? []
      list.push({
        lineNumber: typeof obj.line === 'number' ? obj.line : 0,
        line: typeof obj.text === 'string' ? obj.text : '',
      })
      grouped.set(obj.path, list)
    }
    if (grouped.size > 0) {
      const files = [...grouped.entries()].map(([path, matches]) => ({ path, matches }))
      const total = files.reduce((sum, f) => sum + f.matches.length, 0)
      return {
        for: 'result',
        view: {
          card: 'search',
          shape: 'matches',
          files,
          total: typeof out.count === 'number' && out.count >= total ? out.count : total,
          truncated: out.truncated === true,
        },
      }
    }
  }

  if (!failed && name === 'glob' && out !== undefined && Array.isArray(out.paths)) {
    const paths = out.paths.filter((p): p is string => typeof p === 'string')
    if (paths.length > 0) {
      return {
        for: 'result',
        view: { card: 'search', shape: 'paths', paths, total: paths.length, truncated: out.truncated === true },
      }
    }
  }

  // U-16：MCP / 自定义 / 子智能体工具按名称 + 结果结构回退到原子卡片变体（不篡改工具名）。
  if (!failed) {
    const shortName = name.toLowerCase().replace(/^mcp__[^_]+__/, '')
    if (out !== undefined && /search|grep|find_code|code_search|lookup/.test(shortName)) {
      const rawItems = Array.isArray(out.results)
        ? out.results
        : Array.isArray(out.matches)
          ? out.matches
          : Array.isArray(out.items)
            ? out.items
            : Array.isArray(out.paths)
              ? out.paths
              : undefined
      if (rawItems !== undefined) {
        const paths = rawItems
          .map((item) => {
            if (typeof item === 'string') return item
            const obj = asRecord(item)
            if (obj === undefined) return undefined
            if (typeof obj.path === 'string') return obj.path
            if (typeof obj.file === 'string') return obj.file
            return undefined
          })
          .filter((p): p is string => typeof p === 'string' && p.length > 0)
        if (paths.length > 0) {
          if (rawItems.every((item) => typeof item === 'string')) {
            return {
              for: 'result',
              view: { card: 'search', shape: 'paths', paths: paths.slice(0, 100), total: paths.length, truncated: out.truncated === true },
            }
          }
          const grouped = new Map<string, Array<{ lineNumber: number; line: string }>>()
          for (const item of rawItems) {
            const obj = asRecord(item)
            if (obj === undefined) continue
            const p = typeof obj.path === 'string' ? obj.path : typeof obj.file === 'string' ? obj.file : undefined
            if (p === undefined) continue
            const list = grouped.get(p) ?? []
            list.push({
              lineNumber: typeof obj.line === 'number' ? obj.line : typeof obj.lineNumber === 'number' ? obj.lineNumber : 0,
              line: typeof obj.text === 'string' ? obj.text : typeof obj.lineText === 'string' ? obj.lineText : '',
            })
            grouped.set(p, list)
          }
          if (grouped.size > 0) {
            const files = [...grouped.entries()].map(([p, matches]) => ({ path: p, matches }))
            const total = files.reduce((sum, f) => sum + f.matches.length, 0)
            return {
              for: 'result',
              view: { card: 'search', shape: 'matches', files, total, truncated: out.truncated === true },
            }
          }
        }
      }
    }
    if (out !== undefined && /command|shell|exec|bash|run_script|terminal/.test(shortName) && typeof out.stdout === 'string') {
      const stderr = typeof out.stderr === 'string' ? out.stderr : ''
      const combined = stderr.length > 0 ? (out.stdout.length > 0 ? `${out.stdout}\n${stderr}` : stderr) : out.stdout
      const exitCode = typeof out.exit_code === 'number' ? out.exit_code : typeof out.exitCode === 'number' ? out.exitCode : undefined
      return {
        for: 'result',
        view: {
          card: 'terminal',
          ...(typeof out.command === 'string' && out.command.length > 0 ? { title: out.command } : {}),
          output: combined.length > 0 ? combined : text,
          ...(exitCode !== undefined ? { exitCode } : {}),
        },
      }
    }
  }

  return undefined
}

function historyEntryOf(event: SessionEvent): { event: SessionEvent; view?: { for: 'call' | 'result'; view: Record<string, unknown> } } {
  const view = toolViewOfEvent(event)
  return view === undefined ? { event } : { event, view }
}
