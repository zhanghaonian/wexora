/**
 * agent 增强域的方法装配：goal（复用）+ plan / task（Wexora 扩展）。
 *
 * 与 `methods.ts` 的分工：`methods.ts` 由主会话接线，本文件只导出
 * `registerAgentExtrasMethods(deps)`，由 `index.ts` 在 `registerAllMethods`
 * 之后调用一次。两组方法名不重叠（本文件不含 `goal.*` 的重复注册，
 * 只暴露读面 `goal.current` —— 写接口仍在 methods.ts）。
 *
 * 形状约定：
 *   - plan.* / task.* 不在框架的 `UNARY_VALUE_SCHEMAS` 里（客户端没有这两张表），
 *     所以形状对齐的是 `muxFrameSchema` / `session/projection` 的载荷形状：
 *     返回值里的 PlanItem / TaskItem 就是投影帧 `value` 里会出现的同一个对象。
 *   - 错误码只用 `rpcErrorSchema` 里已有的 code（一律 `bad-request` + `{issues}`）。
 */
import type { GoalService, GoalRef } from '../services/goals.js'
import type { PlanService, PlanItem, PlanProposal, PlanItemStatus, PlanStatus, PlanNodeType } from '../services/plans.js'
import type { TaskService, TaskItem, TaskStatus } from '../services/tasks.js'
import { registerMethods } from '../rpc/router.js'
import { RpcFailure } from '../rpc/protocol.js'
import { auditLog } from '../services/audit.js'
import { setPermissionRule, suggestPermissionRule, serializePermissionRules } from '../services/toolPermissions.js'
import { dataFile } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface AgentExtrasDeps {
  goals: GoalService
  plans: PlanService
  tasks: TaskService
}

/** 从 payload 取 `{id, revision}`（与 methods.ts 的 refOf 同语义）。 */
function refOf(value: unknown): GoalRef {
  if (typeof value !== 'object' || value === null) {
    throw new RpcFailure('bad-request', 'goal ref is required', { issues: ['goal ref is required'] })
  }
  const record = value as Record<string, unknown>
  const id = record.id
  const revision = record.revision
  if (typeof id !== 'string' || id.length === 0 || typeof revision !== 'number') {
    throw new RpcFailure('bad-request', 'goal ref must be { id, revision }', { issues: ['goal ref must be { id, revision }'] })
  }
  return { id, revision }
}

function sessionIdOf(payload: unknown): string {
  const value = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).sessionId : undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
  }
  return value
}

function optionalString(payload: unknown, key: string): string | undefined {
  const value = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)[key] : undefined
  return value === undefined ? undefined : String(value)
}

/** P2-1：计划项的扩展字段（阶段 / 优先级 / 节点类型 / 元数据）。 */
function planItemExtras(raw: unknown): {
  phase?: string
  priority?: number
  nodeType?: PlanNodeType
  metadata?: Record<string, unknown>
} {
  if (typeof raw !== 'object' || raw === null) return {}
  const record = raw as Record<string, unknown>
  return {
    ...(typeof record.phase === 'string' ? { phase: record.phase } : {}),
    ...(typeof record.priority === 'number' ? { priority: record.priority } : {}),
    ...(typeof record.nodeType === 'string' ? { nodeType: record.nodeType as PlanNodeType } : {}),
    ...(record.metadata !== null && typeof record.metadata === 'object'
      ? { metadata: record.metadata as Record<string, unknown> }
      : {}),
  }
}

function optionalNumber(payload: unknown, key: string): number | undefined {
  const value = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)[key] : undefined
  return typeof value === 'number' ? value : undefined
}

function optionalStringArray(payload: unknown, key: string): string[] | undefined {
  const value = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)[key] : undefined
  if (!Array.isArray(value)) return undefined
  return value.map((entry) => String(entry))
}

function optionalItems(payload: unknown, key: string): unknown[] | undefined {
  const value = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>)[key] : undefined
  return Array.isArray(value) ? value : undefined
}

export function registerAgentExtrasMethods(deps: AgentExtrasDeps): void {
  const { goals, plans, tasks } = deps

  // B2：审批卡「总是允许（所有会话）」持久化规则钩子——写入内存规则表并原子落盘 tool-rules.json，
  // 启动时 registerToolMethods 的 restore() 会自动恢复同一份文件。
  plans.setPersistentAllowHook((suggestion) => {
    setPermissionRule({
      tool: suggestion.tool,
      effect: 'allow',
      pattern: suggestion.pattern,
      field: suggestion.field,
      reason: suggestion.reason,
    })
    safeAtomicWriteFileSync(dataFile('tool-rules.json'), serializePermissionRules(), 'tool-rules')
    auditLog.record({
      type: 'permission.rule-set',
      actor: 'user',
      target: `${suggestion.tool}:allow`,
      outcome: 'ok',
      data: { source: 'approval-card-always', pattern: suggestion.pattern, field: suggestion.field },
    })
  })

  registerMethods({
    // ---------------------------------------------------------- goal（读面）
    // 写接口在 methods.ts（goal.create/edit/pause/resume/complete/clear）。
    // 这里补读面：客户端重连后从投影拿不到历史，得有一次主动读。
    'goal.current': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return { projection: goals.projection(sessionId) }
    },
    'goal.history': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return { events: goals.events(sessionId) }
    },
    'goal.block': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const record = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
      return goals.block(sessionId, refOf(record.ref), record.reason)
    },

    // ---------------------------------------------------------- plan
    'plan.start': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const title = optionalString(payload, 'title') ?? ''
      return plans.start(
        sessionId,
        title,
        optionalString(payload, 'summary') ?? '',
        (optionalItems(payload, 'items') ?? []) as Array<{
          content: string
          status?: PlanItemStatus
          dependsOn?: string[]
          note?: string
          phase?: string
          priority?: number
          nodeType?: PlanNodeType
          metadata?: Record<string, unknown>
        }>,
      )
    },
    'plan.get': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const proposalId = optionalString(payload, 'proposalId') ?? ''
      return { proposal: plans.get(sessionId, proposalId) }
    },
    'plan.current': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return { projection: plans.projection(sessionId) }
    },
    'plan.history': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return { events: plans.events(sessionId) }
    },
    'plan.addItem': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const proposalId = optionalString(payload, 'proposalId') ?? ''
      const raw = (typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).item : undefined) ?? {}
      return plans.addItem(sessionId, proposalId, {
        content: String((raw as Record<string, unknown>).content ?? ''),
        ...(typeof (raw as Record<string, unknown>).status === 'string' ? { status: (raw as Record<string, unknown>).status as PlanItemStatus } : {}),
        ...(Array.isArray((raw as Record<string, unknown>).dependsOn) ? { dependsOn: ((raw as Record<string, unknown>).dependsOn as unknown[]).map((entry) => String(entry)) } : {}),
        ...(typeof (raw as Record<string, unknown>).note === 'string' ? { note: String((raw as Record<string, unknown>).note) } : {}),
        ...planItemExtras(raw),
      })
    },
    'plan.updateItem': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const proposalId = optionalString(payload, 'proposalId') ?? ''
      const itemId = optionalString(payload, 'itemId') ?? ''
      const content = optionalString(payload, 'content')
      const status = optionalString(payload, 'status')
      const dependsOn = optionalStringArray(payload, 'dependsOn')
      const note = optionalString(payload, 'note')
      const phase = optionalString(payload, 'phase')
      const priority = optionalNumber(payload, 'priority')
      const nodeType = optionalString(payload, 'nodeType')
      const metadata =
        typeof payload === 'object' && payload !== null && (payload as Record<string, unknown>).metadata !== null && typeof (payload as Record<string, unknown>).metadata === 'object'
          ? ((payload as Record<string, unknown>).metadata as Record<string, unknown>)
          : undefined
      return plans.updateItem(sessionId, proposalId, itemId, {
        ...(content === undefined ? {} : { content }),
        ...(status === undefined ? {} : { status: status as PlanItemStatus }),
        ...(dependsOn === undefined ? {} : { dependsOn }),
        ...(note === undefined ? {} : { note }),
        ...(phase === undefined ? {} : { phase }),
        ...(priority === undefined ? {} : { priority }),
        ...(nodeType === undefined ? {} : { nodeType: nodeType as PlanNodeType }),
        ...(metadata === undefined ? {} : { metadata }),
      })
    },
    'plan.removeItem': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return plans.removeItem(sessionId, optionalString(payload, 'proposalId') ?? '', optionalString(payload, 'itemId') ?? '')
    },
    'plan.replaceItems': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const proposalId = optionalString(payload, 'proposalId') ?? ''
      return plans.replaceItems(
        sessionId,
        proposalId,
        (optionalItems(payload, 'items') ?? []) as Array<{
          content: string
          status?: PlanItemStatus
          dependsOn?: string[]
          note?: string
          phase?: string
          priority?: number
          nodeType?: PlanNodeType
          metadata?: Record<string, unknown>
        }>,
      )
    },
    'plan.approve': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return plans.approve(sessionId, optionalString(payload, 'proposalId') ?? '', optionalString(payload, 'reason') ?? '')
    },
    'plan.reject': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return plans.reject(sessionId, optionalString(payload, 'proposalId') ?? '', optionalString(payload, 'reason') ?? '')
    },
    'plan.cancel': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return plans.cancel(sessionId, optionalString(payload, 'proposalId') ?? '', optionalString(payload, 'reason') ?? '')
    },
    // P2-1：计划 DAG（节点 + 依赖边 + 阶段）。
    'plan.dag': async (payload) => plans.dag(sessionIdOf(payload)),
    // P2-1：人工检查点（human-checkpoint 节点）。
    'plan.checkpoint': async (payload) => ({ checkpoint: plans.checkpoint(sessionIdOf(payload)) }),
    'plan.answerCheckpoint': async (payload) =>
      plans.answerCheckpoint(
        sessionIdOf(payload),
        optionalString(payload, 'itemId') ?? '',
        optionalString(payload, 'answer') ?? '',
      ),

    // ---------------------------------------------------------- 工具审批
    'approval.request': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const approval = plans.requestApproval({
        sessionId,
        toolName: optionalString(payload, 'toolName') ?? '',
        ...(optionalString(payload, 'callId') === undefined ? {} : { callId: optionalString(payload, 'callId') }),
        ...(optionalString(payload, 'reason') === undefined ? {} : { reason: optionalString(payload, 'reason') }),
      })
      return { approval }
    },
    'approval.pending': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return { approvals: plans.pendingApprovals(sessionId) }
    },
    'approval.cancel': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return plans.cancelApproval(sessionId, optionalString(payload, 'approvalId') ?? '')
    },

    // B2：审批卡预览「总是允许同类」会生成的规则文案（只读，不执行、不改规则表）。
    'approval.rulePreview': async (payload) => {
      const obj = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const approvalId = typeof obj.approvalId === 'string' ? obj.approvalId : undefined
      const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : undefined
      let toolName = typeof obj.toolName === 'string' ? obj.toolName : ''
      let args: Record<string, unknown> | undefined =
        obj.arguments !== null && typeof obj.arguments === 'object' && !Array.isArray(obj.arguments)
          ? (obj.arguments as Record<string, unknown>)
          : undefined
      if (approvalId !== undefined && sessionId !== undefined) {
        const found = plans.pendingApprovals(sessionId).find((a) => a.approvalId === approvalId)
        if (found !== undefined) {
          toolName = found.toolName
          if (args === undefined) args = found.arguments
        }
      }
      if (toolName.trim().length === 0) {
        throw new RpcFailure('bad-request', 'toolName is required', { issues: ['toolName is required'] })
      }
      const suggestion = suggestPermissionRule(toolName.trim(), args, 'allow') ?? null
      return {
        suggestion,
        label: suggestion === null ? '' : `${suggestion.tool} · ${suggestion.reason}`,
      }
    },

    // ---------------------------------------------------------- task
    'task.list': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return { tasks: tasks.projection(sessionId) }
    },
    'task.history': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return { events: tasks.events(sessionId) }
    },
    'task.create': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return tasks.create(sessionId, optionalString(payload, 'content') ?? '', {
        ...(optionalString(payload, 'status') === undefined ? {} : { status: optionalString(payload, 'status') as TaskStatus }),
        ...(optionalStringArray(payload, 'dependsOn') === undefined ? {} : { dependsOn: optionalStringArray(payload, 'dependsOn') }),
        ...(optionalString(payload, 'note') === undefined ? {} : { note: optionalString(payload, 'note') }),
      })
    },
    'task.update': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return tasks.update(sessionId, optionalString(payload, 'taskId') ?? '', {
        ...(optionalString(payload, 'content') === undefined ? {} : { content: optionalString(payload, 'content') }),
        ...(optionalString(payload, 'status') === undefined ? {} : { status: optionalString(payload, 'status') as TaskStatus }),
        ...(optionalStringArray(payload, 'dependsOn') === undefined ? {} : { dependsOn: optionalStringArray(payload, 'dependsOn') }),
        ...(optionalString(payload, 'note') === undefined ? {} : { note: optionalString(payload, 'note') }),
      })
    },
    'task.setStatus': async (payload) => {
      const sessionId = sessionIdOf(payload)
      const status = optionalString(payload, 'status')
      if (status === undefined) {
        throw new RpcFailure('bad-request', 'status is required', { issues: ['status is required'] })
      }
      return tasks.setStatus(sessionId, optionalString(payload, 'taskId') ?? '', status as TaskStatus)
    },
    'task.remove': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return tasks.remove(sessionId, optionalString(payload, 'taskId') ?? '')
    },
    'task.replace': async (payload) => {
      const sessionId = sessionIdOf(payload)
      return tasks.replace(
        sessionId,
        (optionalItems(payload, 'tasks') ?? []) as Array<{ id?: string; content: string; status?: TaskStatus; dependsOn?: string[]; note?: string }>,
      )
    },

    // ---------------------------------------------------------- 跨会话任务板
    'taskBoard.list': async (payload) => {
      const scope = optionalString(payload, 'scope')
      return tasks.listCrossSession(
        scope === 'workspace' || scope === 'global' || scope === 'session' ? scope : undefined,
        optionalString(payload, 'workspaceId'),
      )
    },
    'taskBoard.create': async (payload) => {
      const scope = optionalString(payload, 'scope')
      if (scope !== 'workspace' && scope !== 'global') {
        throw new RpcFailure('bad-request', 'scope must be workspace | global', {
          issues: ['scope must be workspace | global'],
        })
      }
      const dueAt = (payload as { dueAt?: unknown } | null)?.dueAt
      const priority = optionalString(payload, 'priority')
      return tasks.createCrossSession({
        content: optionalString(payload, 'content') ?? '',
        scope,
        ...(optionalString(payload, 'workspaceId') === undefined ? {} : { workspaceId: optionalString(payload, 'workspaceId') }),
        ...(optionalString(payload, 'note') === undefined ? {} : { note: optionalString(payload, 'note') }),
        ...(typeof dueAt === 'number' && Number.isFinite(dueAt) ? { dueAt } : {}),
        ...(priority === 'low' || priority === 'high' ? { priority } : {}),
        ...(optionalStringArray(payload, 'dependsOn') === undefined ? {} : { dependsOn: optionalStringArray(payload, 'dependsOn') }),
      })
    },
    'taskBoard.update': async (payload) => {
      const dueAt = (payload as { dueAt?: unknown } | null)?.dueAt
      const priority = optionalString(payload, 'priority')
      return tasks.updateCrossSession(optionalString(payload, 'taskId') ?? '', {
        ...(optionalString(payload, 'content') === undefined ? {} : { content: optionalString(payload, 'content') }),
        ...(optionalString(payload, 'status') === undefined ? {} : { status: optionalString(payload, 'status') as TaskStatus }),
        ...(optionalString(payload, 'note') === undefined ? {} : { note: optionalString(payload, 'note') }),
        ...(typeof dueAt === 'number' && Number.isFinite(dueAt) ? { dueAt } : {}),
        ...(priority === 'low' || priority === 'high' ? { priority } : {}),
        ...(optionalStringArray(payload, 'dependsOn') === undefined ? {} : { dependsOn: optionalStringArray(payload, 'dependsOn') }),
      })
    },
    'taskBoard.remove': async (payload) => {
      return tasks.removeCrossSession(optionalString(payload, 'taskId') ?? '')
    },

    // ---------------------------------------------------------- 审批历史
    'approval.history': async (payload) => {
      const sessionId = optionalString(payload, 'sessionId')
      const entries = auditLog
        .list(500, 'approval.')
        .filter((entry) => sessionId === undefined || entry.sessionId === sessionId)
      return { entries }
    },
    'approval.export': async () => ({ text: auditLog.export() }),
  })
}

// 类型再导出：调用方（verify 脚本与 index.ts）用同一份类型描述。
export type { PlanItem, PlanProposal, PlanItemStatus, PlanStatus, TaskItem, TaskStatus }
