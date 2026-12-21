/**
 * 智能体域（agent）统一出口。
 *
 * 名册入口：`@wexora/client-agent`（在 `src/features/chat/roster.ts` 里），
 * 由对话域装配层 apply 进 cordis 客户端运行时。此处只导出域内能力，不自带 boot。
 *
 * 契约表 `api-namespaces.ts` 是前后端之间的唯一事实来源：
 * 后端 `server/src/methods.ts`（含各域方法模块 `methods/*.ts`）注册同名 wire 方法，
 * 前端由此暴露 `connection.api.<命名空间>.<方法>(对象负载)`。
 */

export { apply, inject, agentInjected } from './client'
export type { AgentApiService } from './client'
export { AgentSection } from './AgentSection'
export type { AgentSectionInjected, AgentSectionProps } from './AgentSection'
export {
  buildAgentHost,
  agentCallFromConnection,
  agentCallFromConnectionOrOrigin,
} from './host'
export type {
  AgentHost,
  AgentCall,
  PlanStatus,
  PlanItemStatus,
  PlanItem,
  PlanProposal,
  PlanProjection,
  PlanHistoryEvent,
  TaskStatus,
  TaskItem,
  ToolView,
  ToolPermissionMode,
  ToolPermissionView,
  ApprovalOutcome,
  PendingApproval,
  GoalPhase,
  GoalBlockReason,
  GoalSnapshot,
  GoalProjection,
  GoalHistoryEvent,
  GoalRef,
  SubagentMode,
  SubagentActivity,
  SubagentChildEntry,
  SubagentDiagnosticEntry,
  SubagentListEntry,
  MemoryScope,
  MemoryEntry,
} from './host'
export {
  AGENT_API_NAMESPACES,
  AGENT_NAMESPACE_PREFIX,
  buildAgentFacades,
} from './api-namespaces'
export type {
  AgentNamespace,
  AgentNamespaceMethods,
  AgentFacade,
  AgentUnaryMethod,
} from './api-namespaces'
export { AGENT_NS, zh, en } from './locales'
export type { AgentKey } from './locales'