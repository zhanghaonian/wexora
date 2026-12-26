/**
 * plan 域（Wexora 扩展）：计划提案落库 + 状态机 + 工具审批回执。
 *
 * 与 `dsh-plan-mode` 的区别：框架的 plan 是「计划模式」开关（投影
 * `{active, pending}`，走 `plan/mode` 事件），没有「提案 → 审批 → 执行」这条链。
 * Wexora 需要一个可落库的计划提案面，所以这里自带词汇：
 *
 *   状态机：pending --approve--> approved --reject--> rejected
 *                                  \--cancel--> cancelled
 *   会话事件（`session/event` 帧，event.type）：
 *     plan/start —— 开一份提案（标题 + 摘要）
 *     plan/item  —— 提案下的一行（内容 / 状态 / 依赖）
 *     plan/end   —— 提案收束（approved / rejected / cancelled）
 *   投影：`plan` 单元，值 `{ proposal, items }` 或 `null`（无提案时）。
 *
 * 工具审批走 mux 的 `approval/requested` / `approval/resolved` 帧（框架的
 * ApprovalService 契约）：requested 帧的 rpcId 是稳定 id，客户端用
 * `POST /api/respond` 回一条 client-response（result.value 为
 * `{sessionId, approvalId, outcome:'allowed-once'|'rejected'}`），
 * `server.ts` 把回执落进这里，本服务再落 `approval/decided` 并发 resolved 帧。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { sessionProjections } from './sessionProjections.js'
import { questionService } from './questions.js'
import { redactValue } from '../utils/redact.js'
import { auditLog } from './audit.js'
import { setPlanMode, suggestPermissionRule, addSessionPermissionRule, setPermissionRule, type PermissionRuleField } from './toolPermissions.js'
import { mergeApprovedArgs, parseApprovalScope, sanitizeModifiedArgs, type ApprovalDecisionScope } from './approvalDecision.js'
import { ensureDataDir } from '../store/paths.js'
import { migrateFile, withSchemaVersion } from '../store/schema.js'
import { startStateSync } from './state-persist.js'

// ------------------------------------------------------------------ 词汇

export type PlanStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'

/** Plan 审批卡可选执行模式：自动连续执行 / 逐步审阅执行 / Goal 循环执行。 */
export type PlanExecutionMode = 'auto' | 'stepwise' | 'goal'

export type PlanItemStatus = 'pending' | 'in_progress' | 'completed' | 'blocked'

/** P2-1：计划节点类型。`human-checkpoint` 执行到该节点时暂停等输入。 */
export type PlanNodeType = 'task' | 'phase' | 'human-checkpoint' | 'condition' | 'loop'

export interface PlanItem {
  id: string
  /** 一行计划的内容（祈使句）。 */
  content: string
  status: PlanItemStatus
  /** 依赖的其他行 id（必须 completed 才能开工）。 */
  dependsOn: string[]
  /** 备注（可选）。 */
  note?: string
  /** P2-1：阶段名（同一 phase 的任务在 UI 上归组）。 */
  phase?: string
  /** P2-1：优先级（数字越小越靠前）。 */
  priority?: number
  /** P2-1：节点类型；缺省 `task`。 */
  nodeType?: PlanNodeType
  /** P2-1：节点元数据（人工检查点的提示 / 选项等）。 */
  metadata?: Record<string, unknown>
}

export interface PlanProposal {
  id: string
  sessionId: string
  title: string
  summary: string
  status: PlanStatus
  items: PlanItem[]
  createdAt: number
  updatedAt: number
  /** 收束原因（approved/rejected/cancelled 时的说明）。 */
  closedReason?: string
  /** 批准时选择的执行模式（缺省 auto，与旧行为一致）。 */
  executionMode?: PlanExecutionMode
  /** 用户在审批卡编辑/保存过的 Markdown 原文。 */
  markdown?: string
}

/** `plan` 投影值：无提案时为 null。 */
export interface PlanProjection {
  proposal: PlanProposal
  items: PlanItem[]
}

// ------------------------------------------------------------------ 事件载荷

export interface PlanStartData {
  proposalId: string
  title: string
  summary: string
  status: PlanStatus
}

export interface PlanItemData {
  proposalId: string
  itemId: string
  content: string
  status: PlanItemStatus
  dependsOn: string[]
  note?: string
  phase?: string
  priority?: number
  nodeType?: PlanNodeType
  metadata?: Record<string, unknown>
}

export interface PlanEndData {
  proposalId: string
  status: PlanStatus
  reason?: string
  items: PlanItem[]
}

// ------------------------------------------------------------------ 审批

export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

export interface PendingApproval {
  approvalId: string
  sessionId: string
  toolName: string
  callId?: string
  reason?: string
  /**
   * 触发审批的工具入参快照（给 Wexora 的审批页展示用）。
   *
   * 注意：**不进** `approval/requested` 帧 —— 客户端的帧 schema 是严格的，
   * 多字段可能被丢弃或解析失败。这里只走 `approval.pending` RPC，供
   * Wexora 自己的审批页展示「模型到底想做什么」。
   */
  arguments?: Record<string, unknown>
  /**
   * 变更预览（P0-2）：`write_file` / `edit_file` 的 unified diff。
   * 审批页据此渲染行级 diff，用户不用先点「允许」才知道改了什么。
   */
  diff?: string
  /** 副作用标签（`overwrite-file` / `edit-file` / `execute-command` / `network-request` …）。 */
  effects?: string[]
  /** 影响对象：文件路径 / 命令 / URL。 */
  target?: string
  /** 命令风险分级（仅 run_command / job_start）。 */
  risk?: { risk: string; reason: string }
  /** requested 帧的 rpcId：客户端回执要原样带回来。 */
  rpcId: string
  outcome?: ApprovalOutcome
  createdAt: number
  resolvedAt?: number
}

/** 会话事件（与 SessionService 的 SessionEvent 同形）。 */
export interface PlanSessionEvent {
  type: string
  seq: number
  time: number
  data: unknown
  sourceEventSeqs?: number[]
  surfaceOp?: 'append' | 'replace'
  ignorable?: true
}

const proposals = new Map<string, PlanProposal[]>()

/** A-9：跨会话列出最近计划提案（供任务中心统一视图镜像）。 */
export function listAllProposals(limit = 500): Array<{ sessionId: string; proposal: PlanProposal }> {
  const all: Array<{ sessionId: string; proposal: PlanProposal }> = []
  for (const [sessionId, list] of proposals) {
    for (const proposal of list) all.push({ sessionId, proposal })
  }
  all.sort((a, b) => b.proposal.updatedAt - a.proposal.updatedAt)
  return all.slice(0, Math.max(1, limit))
}

const pending = new Map<string, PendingApproval>()

/** B2：审批后一次性决策结果（由执行器 `consumeApprovalDecision` 消费并删除，避免驻留内存）。 */
export interface ApprovalDecisionResult {
  outcome: ApprovalOutcome | 'timeout'
  modifiedArgs?: Record<string, unknown>
  decisionScope?: ApprovalDecisionScope
  appliedRule?: { tool: string; field?: PermissionRuleField; pattern: string }
}
const decisionResults = new Map<string, ApprovalDecisionResult>()
/** 服务端私有的未脱敏原始入参（绝不写入 RPC / 事件日志，仅在改参合并时还原真实密钥值）。 */
const originalApprovalArgs = new Map<string, Record<string, unknown>>()
const eventLogs = new Map<string, PlanSessionEvent[]>()

// P4-4：落盘。计划审批到一半重启，计划不能丢。
// `pending` 里的 rpcId 是进程内有效的（客户端回执要原样带回），重启后这些
// 审批已经无法被响应，所以只恢复 proposals，pending 清空。
const PLANS_FILE = path.join(ensureDataDir(), 'plans.json')
const plansMigration = migrateFile(PLANS_FILE, [], () => ({ proposals: {} }))
for (const [sessionId, list] of Object.entries(
  (plansMigration.data.proposals ?? {}) as Record<string, PlanProposal[]>,
)) {
  if (Array.isArray(list)) proposals.set(sessionId, list)
}
startStateSync(PLANS_FILE, () => withSchemaVersion({ proposals: Object.fromEntries(proposals) }))
/** 工具审批默认超时：挂起本轮等人工点，超时按拒绝处理。 */
const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000
let itemSeq = 0

function nextItemId(): string {
  itemSeq += 1
  return `plan-item-${itemSeq.toString(36)}`
}

function requireSession(sessionId: string): string {
  if (sessionId.trim().length === 0) {
    throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
  }
  return sessionId
}

function list(sessionId: string): PlanProposal[] {
  let rows = proposals.get(sessionId)
  if (rows === undefined) {
    rows = []
    proposals.set(sessionId, rows)
  }
  return rows
}

function eventLog(sessionId: string): PlanSessionEvent[] {
  let log = eventLogs.get(sessionId)
  if (log === undefined) {
    log = []
    eventLogs.set(sessionId, log)
  }
  return log
}

/**
 * 会话事件落库口：计划 / 审批事件除了发 mux 帧与投影，还要进会话自己的事件流，
 * 否则 `session.history` 看不到审批审计对，重开会话也查不到。
 * 由 index.ts 注入（SessionService.appendExternal）。
 */
let sessionEventSink: ((sessionId: string, type: string, data: unknown) => void) | undefined

export function setPlanSessionEventSink(sink: ((sessionId: string, type: string, data: unknown) => void) | undefined): void {
  sessionEventSink = sink
}

function append(sessionId: string, type: string, data: unknown): PlanSessionEvent {
  const log = eventLog(sessionId)
  const event: PlanSessionEvent = { type, seq: log.length + 1, time: Date.now(), data }
  log.push(event)
  // 事件帧与投影帧同一条 mux 流；帧载荷必须是完整 MuxFrame。
  eventBus.publishMux('session/event', { type: 'session/event', sessionId, event })
  // 同步落进会话事件流（失败不影响发帧）。
  try {
    sessionEventSink?.(sessionId, type, data)
  } catch {
    /* 会话可能已不存在；审计事件仍留在本域事件日志里 */
  }
  return event
}

function publishProjection(sessionId: string): void {
  const projection = planProjection(sessionId)
  if (projection === null) return
  const seq = eventLog(sessionId).length
  sessionProjections.publishExternal('plan', sessionId, projection, seq)
}

// ------------------------------------------------------------------ 服务

export class PlanService {
  // -------------------------------------------------------------- 投影/事件

  /** 等审批结果的会话工具循环（resolveApproval 时唤醒）。 */
  private readonly approvalWaiters = new Map<string, { resolve: (outcome: ApprovalOutcome) => void }>()

  projection(sessionId: string): PlanProjection | null {
    return planProjection(sessionId)
  }

  events(sessionId: string): PlanSessionEvent[] {
    return [...eventLog(sessionId)]
  }

  /** 取一份提案（不存在报错）。 */
  get(sessionId: string, proposalId: string): PlanProposal {
    const found = list(sessionId).find((row) => row.id === proposalId)
    if (found === undefined) {
      throw new RpcFailure('bad-request', `plan "${proposalId}" not found`, { issues: [`plan "${proposalId}" not found`] })
    }
    return found
  }

  // -------------------------------------------------------------- 提案

  /**
   * P1-6：回合结束但计划未完成。返回未完成项统计，供 session 层发
   * `plan/stop` 事件并进入 `stopped` 终态。
   *
   * `openSteps > 0` 才算 stopped；全部完成时返回 0，调用方不应造停止条。
   */
  markStopped(sessionId: string): {
    openSteps: number
    done: number
    total: number
    focusStep?: string
    items: PlanItem[]
  } {
    const proposal = list(sessionId).at(-1)
    // 只有「已批准」的计划才算未完成步骤：pending（待批准）/ rejected / cancelled
    // 的计划只是提案，不应让会话进入 stopped 终态，否则每轮都会被误判为「没做完」。
    if (proposal === undefined || proposal.status !== 'approved') {
      return {
        openSteps: 0,
        done: proposal?.items.length ?? 0,
        total: proposal?.items.length ?? 0,
        items: proposal?.items.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })) ?? [],
      }
    }
    const done = proposal.items.filter((item) => item.status === 'completed').length
    const open = proposal.items.filter((item) => item.status !== 'completed')
    const focus = open[0]
    return {
      openSteps: open.length,
      done,
      total: proposal.items.length,
      ...(focus === undefined ? {} : { focusStep: focus.content }),
      items: proposal.items.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })),
    }
  }

  /**
   * P2-1：计划 DAG（节点 + 依赖边 + 阶段）。给前端的 DAG / 时间线视图用。
   */
  dag(sessionId: string): {
    nodes: Array<{
      id: string
      content: string
      status: PlanItemStatus
      phase?: string
      priority?: number
      nodeType: PlanNodeType
    }>
    edges: Array<{ from: string; to: string }>
    phases: string[]
  } {
    const proposal = list(sessionId).at(-1)
    if (proposal === undefined) return { nodes: [], edges: [], phases: [] }
    const nodes = proposal.items.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
      ...(item.phase === undefined ? {} : { phase: item.phase }),
      ...(item.priority === undefined ? {} : { priority: item.priority }),
      nodeType: item.nodeType ?? 'task',
    }))
    const edges = proposal.items.flatMap((item) => item.dependsOn.map((from) => ({ from, to: item.id })))
    const phases = [
      ...new Set(
        proposal.items
          .map((item) => item.phase)
          .filter((phase): phase is string => phase !== undefined && phase.length > 0),
      ),
    ]
    return { nodes, edges, phases }
  }

  /**
   * P2-1：当前等待人工输入的检查点（`human-checkpoint` 节点且状态 blocked）。
   * 没有返回 undefined。
   */
  checkpoint(sessionId: string): {
    itemId: string
    content: string
    metadata?: Record<string, unknown>
  } | undefined {
    const proposal = list(sessionId).at(-1)
    const item = proposal?.items.find(
      (row) => row.nodeType === 'human-checkpoint' && row.status === 'blocked',
    )
    if (item === undefined) return undefined
    return {
      itemId: item.id,
      content: item.content,
      ...(item.metadata === undefined ? {} : { metadata: item.metadata }),
    }
  }

  /** P2-1：回答人工检查点；节点转 completed，计划可以继续。 */
  answerCheckpoint(sessionId: string, itemId: string, answer: string): { item: PlanItem } {
    const proposal = list(sessionId).at(-1)
    if (proposal === undefined) {
      throw new RpcFailure('bad-request', 'no plan for session', { issues: ['no plan for session'] })
    }
    const item = proposal.items.find((row) => row.id === itemId)
    if (item === undefined) {
      throw new RpcFailure('bad-request', `plan item "${itemId}" not found`, { issues: [`plan item "${itemId}" not found`] })
    }
    item.status = 'completed'
    item.note = answer.trim().length > 0 ? answer.trim().slice(0, 2_000) : item.note
    proposal.updatedAt = Date.now()
    append(sessionId, 'plan/checkpoint-answered', { proposalId: proposal.id, itemId, answer: answer.slice(0, 2_000) })
    publishProjection(sessionId)
    return { item: { ...item, dependsOn: [...item.dependsOn] } }
  }

  start(
    sessionId: string,
    title: string,
    summary = '',
    items: Array<{
      content: string
      status?: PlanItemStatus
      dependsOn?: string[]
      note?: string
      phase?: string
      priority?: number
      nodeType?: PlanNodeType
      metadata?: Record<string, unknown>
    }> = [],
  ): { proposal: PlanProposal } {
    const id = requireSession(sessionId)
    const trimmedTitle = title.trim()
    if (trimmedTitle.length === 0) {
      throw new RpcFailure('bad-request', 'plan title must be non-blank', { issues: ['plan title must be non-blank'] })
    }
    const now = Date.now()
    const proposal: PlanProposal = {
      id: `plan-${randomUUID()}`,
      sessionId: id,
      title: trimmedTitle,
      summary: summary.trim(),
      status: 'pending',
      items: [],
      createdAt: now,
      updatedAt: now,
    }
    list(id).push(proposal)
    append(id, 'plan/start', {
      proposalId: proposal.id,
      title: proposal.title,
      summary: proposal.summary,
      status: proposal.status,
    } satisfies PlanStartData)
    for (const raw of items) this.addItem(id, proposal.id, raw)
    publishProjection(id)
    // 计划提案建立即进入计划模式：写 / 执行类工具被闸门拦下，直到批准。
    setPlanMode(id, true)
    return { proposal: this.get(id, proposal.id) }
  }

  /** 整份替换行（UI 折叠渲染用：一次拿到完整清单）。 */
  replaceItems(
    sessionId: string,
    proposalId: string,
    items: Array<{ content: string; status?: PlanItemStatus; dependsOn?: string[]; note?: string }>,
  ): { proposal: PlanProposal } {
    const id = requireSession(sessionId)
    const proposal = this.get(id, proposalId)
    this.assertOpen(proposal)
    const clean = items.map((raw) => normalizeItem(raw, proposal.items))
    proposal.items = clean
    proposal.updatedAt = Date.now()
    for (const item of clean) {
      append(id, 'plan/item', {
        proposalId,
        itemId: item.id,
        content: item.content,
        status: item.status,
        dependsOn: item.dependsOn,
        ...(item.note === undefined ? {} : { note: item.note }),
        ...(item.phase === undefined ? {} : { phase: item.phase }),
        ...(item.priority === undefined ? {} : { priority: item.priority }),
        ...(item.nodeType === undefined ? {} : { nodeType: item.nodeType }),
        ...(item.metadata === undefined ? {} : { metadata: item.metadata }),
      } satisfies PlanItemData)
    }
    publishProjection(id)
    return { proposal: this.get(id, proposalId) }
  }

  addItem(
    sessionId: string,
    proposalId: string,
    raw: {
      content: string
      status?: PlanItemStatus
      dependsOn?: string[]
      note?: string
      phase?: string
      priority?: number
      nodeType?: PlanNodeType
      metadata?: Record<string, unknown>
    },
  ): { item: PlanItem } {
    const id = requireSession(sessionId)
    const proposal = this.get(id, proposalId)
    this.assertOpen(proposal)
    const item = normalizeItem(raw, proposal.items)
    proposal.items.push(item)
    proposal.updatedAt = Date.now()
    append(id, 'plan/item', {
      proposalId,
      itemId: item.id,
      content: item.content,
      status: item.status,
      dependsOn: item.dependsOn,
      ...(item.note === undefined ? {} : { note: item.note }),
      ...(item.phase === undefined ? {} : { phase: item.phase }),
      ...(item.priority === undefined ? {} : { priority: item.priority }),
      ...(item.nodeType === undefined ? {} : { nodeType: item.nodeType }),
      ...(item.metadata === undefined ? {} : { metadata: item.metadata }),
    } satisfies PlanItemData)
    publishProjection(id)
    return { item }
  }

  updateItem(
    sessionId: string,
    proposalId: string,
    itemId: string,
    patch: {
      content?: string
      status?: PlanItemStatus
      dependsOn?: string[]
      note?: string
      phase?: string
      priority?: number
      nodeType?: PlanNodeType
      metadata?: Record<string, unknown>
    },
  ): { item: PlanItem } {
    const id = requireSession(sessionId)
    const proposal = this.get(id, proposalId)
    // 已批准的计划也要能改状态：模型执行时逐步把条目标成 completed，
    // 否则计划永远停在「未完成」，回合结束会被误判成 stopped。
    this.assertEditable(proposal)
    const item = proposal.items.find((row) => row.id === itemId)
    if (item === undefined) {
      throw new RpcFailure('bad-request', `plan item "${itemId}" not found`, { issues: [`plan item "${itemId}" not found`] })
    }
    if (patch.content !== undefined) item.content = requireContent(patch.content)
    if (patch.status !== undefined) item.status = requireItemStatus(patch.status)
    if (patch.dependsOn !== undefined) item.dependsOn = resolveDependencies(patch.dependsOn, proposal.items, item.id)
    if (patch.note !== undefined) item.note = patch.note.trim().length > 0 ? patch.note.trim() : undefined
    if (patch.phase !== undefined) item.phase = patch.phase.trim().length > 0 ? patch.phase.trim() : undefined
    if (patch.priority !== undefined) item.priority = patch.priority
    if (patch.nodeType !== undefined) item.nodeType = patch.nodeType
    if (patch.metadata !== undefined) item.metadata = patch.metadata
    proposal.updatedAt = Date.now()
    append(id, 'plan/item', {
      proposalId,
      itemId: item.id,
      content: item.content,
      status: item.status,
      dependsOn: item.dependsOn,
      ...(item.note === undefined ? {} : { note: item.note }),
      ...(item.phase === undefined ? {} : { phase: item.phase }),
      ...(item.priority === undefined ? {} : { priority: item.priority }),
      ...(item.nodeType === undefined ? {} : { nodeType: item.nodeType }),
      ...(item.metadata === undefined ? {} : { metadata: item.metadata }),
    } satisfies PlanItemData)
    publishProjection(id)
    return { item: { ...item, dependsOn: [...item.dependsOn] } }
  }

  removeItem(sessionId: string, proposalId: string, itemId: string): { removed: true } {
    const id = requireSession(sessionId)
    const proposal = this.get(id, proposalId)
    this.assertOpen(proposal)
    const index = proposal.items.findIndex((row) => row.id === itemId)
    if (index < 0) {
      throw new RpcFailure('bad-request', `plan item "${itemId}" not found`, { issues: [`plan item "${itemId}" not found`] })
    }
    proposal.items.splice(index, 1)
    // 依赖被删行的其它行要清掉悬空引用，否则 UI 折叠时找不到被依赖项。
    for (const row of proposal.items) row.dependsOn = row.dependsOn.filter((dep) => dep !== itemId)
    proposal.updatedAt = Date.now()
    append(id, 'plan/item', { proposalId, itemId, removed: true } satisfies PlanItemRemovalData)
    publishProjection(id)
    return { removed: true }
  }

  // -------------------------------------------------------------- 状态机

  /** 更新 pending 提案的摘要与 Markdown 原文（条目替换走 replaceItems）。 */
  updateDraftMeta(
    sessionId: string,
    proposalId: string,
    patch: { summary?: string; markdown?: string },
  ): { proposal: PlanProposal } {
    const id = requireSession(sessionId)
    const proposal = this.get(id, proposalId)
    this.assertOpen(proposal)
    if (patch.summary !== undefined) proposal.summary = patch.summary.trim()
    if (patch.markdown !== undefined) proposal.markdown = patch.markdown
    proposal.updatedAt = Date.now()
    publishProjection(id)
    return { proposal: this.get(id, proposalId) }
  }

  approve(
    sessionId: string,
    proposalId: string,
    reason = '',
    executionMode?: PlanExecutionMode,
  ): { proposal: PlanProposal } {
    return this.close(sessionId, proposalId, 'approved', reason, executionMode)
  }

  reject(sessionId: string, proposalId: string, reason = ''): { proposal: PlanProposal } {
    return this.close(sessionId, proposalId, 'rejected', reason)
  }

  cancel(sessionId: string, proposalId: string, reason = ''): { proposal: PlanProposal } {
    return this.close(sessionId, proposalId, 'cancelled', reason)
  }

  private close(
    sessionId: string,
    proposalId: string,
    status: 'approved' | 'rejected' | 'cancelled',
    reason: string,
    executionMode?: PlanExecutionMode,
  ): { proposal: PlanProposal } {
    const id = requireSession(sessionId)
    const proposal = this.get(id, proposalId)
    if (proposal.status !== 'pending') {
      throw new RpcFailure('bad-request', `plan "${proposalId}" is already ${proposal.status}`, { issues: [`plan "${proposalId}" is already ${proposal.status}`] })
    }
    proposal.status = status
    if (executionMode !== undefined) proposal.executionMode = executionMode
    proposal.closedReason = reason.trim().length > 0 ? reason.trim() : undefined
    proposal.updatedAt = Date.now()
    append(id, 'plan/end', {
      proposalId,
      status,
      ...(proposal.closedReason === undefined ? {} : { reason: proposal.closedReason }),
      items: proposal.items.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })),
    } satisfies PlanEndData)
    publishProjection(id)
    // 批准 / 拒绝 / 取消都退出计划模式；批准后才允许写 / 执行。
    setPlanMode(id, false)
    return { proposal: this.get(id, proposalId) }
  }

  // -------------------------------------------------------------- 审批

  /** 当前未决审批（UI 待办面用）。 */
  pendingApprovals(sessionId: string): PendingApproval[] {
    return [...pending.values()].filter((row) => row.sessionId === sessionId && row.outcome === undefined)
  }

  /**
   * 发起一次工具审批：发 `approval/requested` 帧并登记未决项。
   * 返回的 rpcId 是这一帧的稳定 id，客户端回执时原样带回。
   */
  requestApproval(input: {
    sessionId: string
    toolName: string
    callId?: string
    reason?: string
    arguments?: Record<string, unknown>
    diff?: string
    effects?: string[]
    target?: string
    risk?: { risk: string; reason: string }
  }): PendingApproval {
    const sessionId = requireSession(input.sessionId)
    if (input.toolName.trim().length === 0) {
      throw new RpcFailure('bad-request', 'toolName is required', { issues: ['toolName is required'] })
    }
    const approval: PendingApproval = {
      approvalId: `approval-${randomUUID()}`,
      sessionId,
      toolName: input.toolName.trim(),
      ...(input.callId === undefined ? {} : { callId: input.callId }),
      ...(input.reason === undefined || input.reason.trim().length === 0 ? {} : { reason: input.reason.trim() }),
      ...(input.arguments === undefined ? {} : { arguments: redactValue(input.arguments) as Record<string, unknown> }),
      // P0-2：影响面随审批一起登记，`approval.pending` 直接带回前端。
      ...(input.diff === undefined ? {} : { diff: input.diff }),
      ...(input.effects === undefined ? {} : { effects: input.effects }),
      ...(input.target === undefined ? {} : { target: input.target }),
      ...(input.risk === undefined ? {} : { risk: input.risk }),
      rpcId: '',
      createdAt: Date.now(),
    }
    if (input.arguments !== undefined) {
      originalApprovalArgs.set(approval.approvalId, structuredClone(input.arguments))
    }
    pending.set(approval.approvalId, approval)
    // 审批帧的 rpcId 必须由服务层指定：客户端回执要原样带回它（框架同款）。
    const rpcId = nextRpcId()
    approval.rpcId = rpcId
    // P3-38：框架的审批卡只认 `reason` 一个文本字段。把 diff / 影响面 /
    // 风险并进去，用户在对话里点「允许」前就能看到改了什么，而不是只有
    // 工具名。完整结构化字段仍走 `approval.pending` RPC（智能体页）。
    const frameReason = [
      approval.reason,
      approval.diff,
      ...(approval.effects ?? []).map((effect) => `影响：${effect}`),
      ...(approval.risk === undefined ? [] : [`风险：${approval.risk.risk}（${approval.risk.reason}）`]),
    ]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join('\n\n')
    const frame: { type: 'approval/requested'; sessionId: string; approvalId: string; toolName: string; callId?: string; reason?: string } = {
      type: 'approval/requested',
      sessionId,
      approvalId: approval.approvalId,
      toolName: approval.toolName,
      ...(approval.callId === undefined ? {} : { callId: approval.callId }),
      ...(frameReason.length === 0 ? {} : { reason: frameReason }),
    }
    eventBus.publish('mux', 'approval/requested', frame, rpcId)
    // 框架的审计对：approval/asked + approval/decided 必须落在会话日志里。
    // Wexora 的 plan 事件面用 plan/approval 记录同一事实（投影不含审计，故不进投影）。
    append(sessionId, 'approval/asked', {
      approvalId: approval.approvalId,
      toolName: approval.toolName,
      ...(approval.callId === undefined ? {} : { callId: approval.callId }),
      ...(approval.reason === undefined ? {} : { reason: approval.reason }),
      ...(approval.arguments === undefined ? {} : { arguments: approval.arguments }),
    })
    auditLog.record({
      type: 'approval.asked',
      sessionId,
      actor: 'model',
      target: approval.toolName,
      outcome: 'asked',
      data: {
        approvalId: approval.approvalId,
        ...(approval.reason === undefined ? {} : { reason: approval.reason }),
        ...(approval.arguments === undefined ? {} : { arguments: approval.arguments }),
      },
    })
    return { ...approval }
  }

  /**
   * 落地客户端回执：`/api/respond` 带回来的 client-response。
   * 返回 carrier receipt（`{accepted:true}` 或 `{accepted:false,reason}`）。
   */
  respond(message: { rpcId: string; result: { ok: boolean; value?: unknown; error?: { code: string; message: string; details?: Record<string, unknown> } } }): { accepted: boolean; reason?: 'not-pending' | 'bad-response' } {
    const value = message.result.ok ? message.result.value : undefined
    const payload = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
    // 问答回执分支（框架的 /api/respond 先查审批、再查问题；这里一个入口服务两类帧）：
    // 载荷带 answer/answers，或该 rpcId 是已登记的 question 帧（含用户取消的 ok:false
    // 回执 —— 那种回执没有 value，只能靠 pending 表识别）。
    if (
      (payload !== undefined && (payload.answer !== undefined || payload.answers !== undefined)) ||
      questionService.isPending(message.rpcId)
    ) {
      return questionService.respond(message)
    }
    if (
      payload === undefined ||
      typeof payload.sessionId !== 'string' ||
      typeof payload.approvalId !== 'string' ||
      (payload.outcome !== 'allowed-once' && payload.outcome !== 'rejected')
    ) {
      // 回执形状不对：客户端能收到的唯一出口是 bad-response（真宿主同款）。
      return { accepted: false, reason: 'bad-response' }
    }
    const approval = pending.get(payload.approvalId)
    if (approval === undefined || approval.outcome !== undefined) {
      return { accepted: false, reason: 'not-pending' }
    }
    // rpcId 必须与 requested 帧一致（框架：respond 回显 requested 帧的 rpcId）。
    if (approval.rpcId !== message.rpcId) return { accepted: false, reason: 'not-pending' }
    const outcome: ApprovalOutcome = payload.outcome === 'allowed-once' ? 'allowed-once' : 'rejected'

    // B2：解析改参与总是允许范围（wire 上的 outcome 仍是 allowed-once，兼容官方帧 schema）。
    const decisionScope: ApprovalDecisionScope = outcome === 'allowed-once' ? parseApprovalScope(payload.decisionScope) : 'once'
    let modifiedArgs: Record<string, unknown> | undefined
    if (outcome === 'allowed-once' && payload.modifiedArgs !== undefined) {
      const sanitized = sanitizeModifiedArgs(payload.modifiedArgs)
      if (!sanitized.ok) return { accepted: false, reason: 'bad-response' }
      modifiedArgs = mergeApprovedArgs(
        originalApprovalArgs.get(approval.approvalId) ?? (approval.arguments ?? {}),
        approval.arguments,
        sanitized.args,
      )
    }

    let appliedRule: { tool: string; field?: PermissionRuleField; pattern: string } | undefined
    if (outcome === 'allowed-once' && decisionScope !== 'once') {
      const ruleArgs = modifiedArgs ?? originalApprovalArgs.get(approval.approvalId) ?? approval.arguments ?? {}
      const suggestion = suggestPermissionRule(approval.toolName, ruleArgs, 'allow')
      if (suggestion !== undefined) {
        if (decisionScope === 'session-similar') {
          addSessionPermissionRule(approval.sessionId, {
            tool: suggestion.tool,
            effect: 'allow',
            pattern: suggestion.pattern,
            field: suggestion.field,
            reason: suggestion.reason,
          })
        } else {
          const allowRule = {
            tool: suggestion.tool,
            effect: 'allow' as const,
            pattern: suggestion.pattern,
            field: suggestion.field,
            reason: suggestion.reason,
          }
          if (this.persistentAllowHook !== undefined) this.persistentAllowHook(allowRule)
          else setPermissionRule(allowRule)
        }
        appliedRule = {
          tool: suggestion.tool,
          field: suggestion.field,
          pattern: suggestion.pattern,
        }
      }
    }

    this.resolveApproval(approval, outcome, payload.sessionId, {
      ...(modifiedArgs === undefined ? {} : { modifiedArgs }),
      decisionScope,
      ...(appliedRule === undefined ? {} : { appliedRule }),
    })
    return { accepted: true }
  }

  /** 主动撤销（用户关闭请求 / 会话取消）。 */
  cancelApproval(sessionId: string, approvalId: string): { accepted: boolean; reason?: 'not-pending' } {
    const approval = pending.get(approvalId)
    if (approval === undefined || approval.outcome !== undefined || approval.sessionId !== sessionId) {
      return { accepted: false, reason: 'not-pending' }
    }
    this.resolveApproval(approval, 'cancelled', sessionId)
    return { accepted: true }
  }

  /**
   * 撤销一个会话的全部未决审批（`session.cancel` 用）。
   * 不这么做的话，cancel 只中断 LLM 流，工具循环仍挂在 `waitForApproval`
   * 上直到超时，会话状态与实际执行脱节。
   */
  cancelAllForSession(sessionId: string): number {
    let count = 0
    for (const approval of [...pending.values()]) {
      if (approval.sessionId !== sessionId || approval.outcome !== undefined) continue
      this.resolveApproval(approval, 'cancelled', sessionId)
      count += 1
    }
    return count
  }

  private persistentAllowHook:
    | ((suggestion: { tool: string; effect: 'allow'; field?: PermissionRuleField; pattern: string; reason?: string }) => void)
    | undefined

  /** 装配持久化「总是允许」规则的落盘回调（在 methods 层注入，避免 plans.ts 直接写工具规则文件）。 */
  setPersistentAllowHook(hook: (suggestion: { tool: string; effect: 'allow'; field?: PermissionRuleField; pattern: string; reason?: string }) => void): void {
    this.persistentAllowHook = hook
  }

  /** 取走并删除一次审批的决策详情（modifiedArgs / 作用范围 / 已应用规则）。 */
  consumeApprovalDecision(approvalId: string): ApprovalDecisionResult | undefined {
    const result = decisionResults.get(approvalId)
    decisionResults.delete(approvalId)
    return result
  }

  private resolveApproval(
    approval: PendingApproval,
    outcome: ApprovalOutcome,
    sessionId: string,
    extra?: { modifiedArgs?: Record<string, unknown>; decisionScope?: ApprovalDecisionScope; appliedRule?: { tool: string; field?: PermissionRuleField; pattern: string } },
  ): void {
    approval.outcome = outcome
    approval.resolvedAt = Date.now()
    pending.delete(approval.approvalId)
    originalApprovalArgs.delete(approval.approvalId)
    if (decisionResults.size >= 500) {
      const oldest = decisionResults.keys().next().value
      if (oldest !== undefined) decisionResults.delete(oldest)
    }
    decisionResults.set(approval.approvalId, {
      outcome,
      ...(extra?.modifiedArgs === undefined ? {} : { modifiedArgs: extra.modifiedArgs }),
      ...(extra?.decisionScope === undefined ? {} : { decisionScope: extra.decisionScope }),
      ...(extra?.appliedRule === undefined ? {} : { appliedRule: extra.appliedRule }),
    })
    // 审计事件（框架 approval/decided）。只记「是否改参 / 作用范围」，不把可能含敏感值的参数全文写进日志。
    append(sessionId, 'approval/decided', {
      approvalId: approval.approvalId,
      toolName: approval.toolName,
      outcome,
      ...(approval.callId === undefined ? {} : { callId: approval.callId }),
      ...(extra?.decisionScope === undefined ? {} : { decisionScope: extra.decisionScope }),
      modified: extra?.modifiedArgs !== undefined,
    })
    auditLog.record({
      type: 'approval.decided',
      sessionId,
      actor: 'user',
      target: approval.toolName,
      outcome,
      data: {
        approvalId: approval.approvalId,
        decisionScope: extra?.decisionScope ?? 'once',
        modified: extra?.modifiedArgs !== undefined,
        ...(extra?.appliedRule === undefined ? {} : { rule: `${extra.appliedRule.tool}:${extra.appliedRule.field ?? ''}:${extra.appliedRule.pattern}` }),
      },
    })
    // resolved 帧（客户端靠它收起待办卡）。
    eventBus.publishMux('approval/resolved', {
      type: 'approval/resolved',
      sessionId,
      approvalId: approval.approvalId,
      outcome,
    })
    // 等在 `waitForApproval` 上的会话工具循环（审批帧一到就放行 / 拒绝）。
    this.approvalWaiters.get(approval.approvalId)?.resolve(outcome)
    this.approvalWaiters.delete(approval.approvalId)
  }

  /**
   * 等一次审批的结果（会话工具闸门用：工具需审批时挂起本轮，等人在
   * `approval/requested` 卡上点允许 / 拒绝）。超时按拒绝处理。
   */
  async waitForApproval(approvalId: string, timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS): Promise<ApprovalOutcome | 'timeout'> {
    const approval = pending.get(approvalId)
    if (approval === undefined) return 'timeout'
    if (approval.outcome !== undefined) return approval.outcome
    return await new Promise<ApprovalOutcome | 'timeout'>((resolve) => {
      const timer = setTimeout(() => {
        this.approvalWaiters.delete(approvalId)
        originalApprovalArgs.delete(approvalId)
        decisionResults.set(approvalId, { outcome: 'timeout' })
        resolve('timeout')
      }, timeoutMs)
      this.approvalWaiters.set(approvalId, {
        resolve: (outcome) => {
          clearTimeout(timer)
          resolve(outcome)
        },
      })
    })
  }

  // -------------------------------------------------------------- 内部

  private assertOpen(proposal: PlanProposal): void {
    if (proposal.status !== 'pending') {
      throw new RpcFailure('bad-request', `plan "${proposal.id}" is ${proposal.status}; only a pending plan can be edited`, {
        issues: [`plan "${proposal.id}" is ${proposal.status}`],
      })
    }
  }

  /** 增删条目只允许 pending；改条目状态（updateItem）pending / approved 都可以。 */
  private assertEditable(proposal: PlanProposal): void {
    if (proposal.status !== 'pending' && proposal.status !== 'approved') {
      throw new RpcFailure('bad-request', `plan "${proposal.id}" is ${proposal.status}; only a pending or approved plan can be updated`, {
        issues: [`plan "${proposal.id}" is ${proposal.status}`],
      })
    }
  }

  /**
   * 回合正常结束时把已批准计划里剩下的条目全部标成 completed。
   * 模型给出最终答复 = 它认为任务已完成；计划清单只是辅助，不能让残留的
   * pending 条目把会话钉在 stopped 终态里反复「继续」。
   */
  completeRemaining(sessionId: string): { completed: number } {
    const id = requireSession(sessionId)
    const proposal = list(id).at(-1)
    if (proposal === undefined || proposal.status !== 'approved') return { completed: 0 }
    // 逐步审阅执行：剩余条目必须留给后续用户确认的新回合，绝不在回合末批量补完。
    if (proposal.executionMode === 'stepwise') return { completed: 0 }
    // P0-9：只补完「进行中 / 待办」的条目。blocked 是模型明确报告的阻塞，
    // 不能因为回合结束就伪造完成——它应该继续以 stopped 终态暴露给用户。
    const open = proposal.items.filter((item) => item.status !== 'completed' && item.status !== 'blocked')
    if (open.length === 0) return { completed: 0 }
    for (const item of open) item.status = 'completed'
    proposal.updatedAt = Date.now()
    append(id, 'plan/item', {
      proposalId: proposal.id,
      completed: open.length,
      items: open.map((item) => ({ id: item.id, content: item.content, status: item.status })),
    })
    publishProjection(id)
    return { completed: open.length }
  }
}

// ------------------------------------------------------------------ 投影

function planProjection(sessionId: string): PlanProjection | null {
  const rows = proposals.get(sessionId)
  if (rows === undefined || rows.length === 0) return null
  const proposal = rows.at(-1)!
  return {
    proposal: { ...proposal, items: proposal.items.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })) },
    items: proposal.items.map((item) => ({ ...item, dependsOn: [...item.dependsOn] })),
  }
}

function requireContent(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcFailure('bad-request', 'plan item content must be a non-empty string', { issues: ['plan item content must be a non-empty string'] })
  }
  return value.trim()
}

const ITEM_STATUSES: PlanItemStatus[] = ['pending', 'in_progress', 'completed', 'blocked']

function requireItemStatus(value: unknown): PlanItemStatus {
  if (typeof value !== 'string' || !ITEM_STATUSES.includes(value as PlanItemStatus)) {
    throw new RpcFailure('bad-request', `plan item status must be one of ${ITEM_STATUSES.join(' | ')}`, {
      issues: [`plan item status must be one of ${ITEM_STATUSES.join(' | ')}`],
    })
  }
  return value as PlanItemStatus
}

/** 依赖必须是本提案内已存在的行，且不能自依赖（无环由 UI/调用方保证，这里只挡自引用）。 */
function resolveDependencies(value: unknown, items: PlanItem[], selfId: string): string[] {
  if (!Array.isArray(value)) {
    throw new RpcFailure('bad-request', 'plan item dependsOn must be an array of item ids', { issues: ['plan item dependsOn must be an array of item ids'] })
  }
  const ids = value.map((entry) => String(entry))
  if (ids.includes(selfId)) {
    throw new RpcFailure('bad-request', 'plan item cannot depend on itself', { issues: ['plan item cannot depend on itself'] })
  }
  return [...new Set(ids)]
}

function normalizeItem(
  raw: {
    content: string
    status?: PlanItemStatus
    dependsOn?: string[]
    note?: string
    phase?: string
    priority?: number
    nodeType?: PlanNodeType
    metadata?: Record<string, unknown>
  },
  existing: PlanItem[],
): PlanItem {
  const id = nextItemId()
  const deps = resolveDependencies(raw.dependsOn ?? [], existing, id)
  return {
    id,
    content: requireContent(raw.content),
    status: raw.status === undefined ? 'pending' : requireItemStatus(raw.status),
    dependsOn: deps,
    ...(raw.note === undefined || raw.note.trim().length === 0 ? {} : { note: raw.note.trim() }),
    ...(raw.phase === undefined || raw.phase.trim().length === 0 ? {} : { phase: raw.phase.trim() }),
    ...(typeof raw.priority === 'number' && Number.isFinite(raw.priority) ? { priority: raw.priority } : {}),
    ...(raw.nodeType === undefined ? {} : { nodeType: raw.nodeType }),
    ...(raw.metadata === undefined ? {} : { metadata: raw.metadata }),
  }
}

// ------------------------------------------------------------------ rpcId

/**
 * 总线的 rpcId 是内部自增的，审批帧要求「requested 的 rpcId 就是回执的 id」。
 * 这里给总线开一个可选的显式 rpcId，保证服务层能预先知道这一帧的 id。
 */
let explicitSeq = 0

function nextRpcId(): string {
  explicitSeq += 1
  return `approval-${explicitSeq.toString(36)}`
}

export interface PlanItemRemovalData {
  proposalId: string
  itemId: string
  removed: true
}
