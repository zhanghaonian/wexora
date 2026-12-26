/**
 * 智能体页的宿主面：计划 / 任务 / 工具 / 工具权限 / 记忆五个域的读写入口。
 *
 * 后端方法（契约表见 `./api-namespaces.ts`，与后端 `server/src/methods/*` 同源）：
 *   - plans / tasks：`server/src/methods/agentExtras.ts`
 *   - tools / toolPermissions：`server/src/methods/tools.ts`
 *   - memory：`server/src/methods/memory.ts`
 *
 * 传输优先复用框架的 `connection.rpc.call('/api', …)`（返回 `RpcResult`：
 * `{ ok: true, value } | { ok: false, error }`），没有 connection 时退回
 * `fetch(location.origin + '/api/<method>')`（浏览器 dev 模式）。
 */

// ------------------------------------------------------------------ 词汇

export type PlanStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export type PlanItemStatus = 'pending' | 'in_progress' | 'completed' | 'blocked'
export type TaskStatus = PlanItemStatus
export type PermissionCategory = 'read' | 'write' | 'exec' | 'network' | 'meta'
export type ToolPermissionMode = 'default' | 'allow' | 'ask' | 'deny'
export type MemoryScope = 'global' | 'workspace' | 'session'

export interface PlanItem {
  id: string
  content: string
  status: PlanItemStatus
  dependsOn: string[]
  note?: string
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
  closedReason?: string
}

export interface PlanProjection {
  proposal: PlanProposal
  items: PlanItem[]
}

/** `plan.history` 的事件（与 `PlanSessionEvent` 同形）。 */
export interface PlanHistoryEvent {
  type: string
  seq: number
  time: number
  data: Record<string, unknown>
}

export interface TaskItem {
  id: string
  sessionId: string
  content: string
  status: TaskStatus
  dependsOn: string[]
  note?: string
  createdAt: number
  updatedAt: number
  scope?: 'session' | 'workspace' | 'global'
  workspaceId?: string
  dueAt?: number
  priority?: 'low' | 'normal' | 'high'
}

export interface ToolView {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  category: PermissionCategory
  approval: 'never' | 'always'
  reason: string
  enabled: boolean
  group?: string
}

export interface ToolPermissionView {
  name: string
  category: PermissionCategory
  approval: 'never' | 'always'
  reason: string
  granted: boolean
  enabled: boolean
  defaultApproval: 'never' | 'always'
  overridden: boolean
}

/** 参数级权限规则（`toolPermission.listRules`）。 */
export interface PermissionRule {
  id: string
  tool: string
  effect: 'allow' | 'ask' | 'deny'
  field?: 'command' | 'path' | 'url' | 'query' | 'any'
  pattern: string
  reason?: string
  createdAt: number
}

/** 审计条目（`audit.list`）。 */
export interface AuditEntry {
  time: number
  type: string
  sessionId?: string
  actor?: string
  target?: string
  outcome?: string
  data?: Record<string, unknown>
}

/** 备份摘要（`backup.list` / `backup.create`）。 */
export interface BackupSummary {
  id: string
  path: string
  label: string
  createdAt: number
  bytes: number
  files: number
  includePlugins: boolean
}

export interface MemoryEntry {
  id: string
  text: string
  scope: MemoryScope
  scopeId: string
  tags: string[]
  source: string
  untrusted: boolean
  weight: number
  createdAt: number
  updatedAt: number
  lastUsedAt: number
  hitCount: number
}

/** 工具分组（`tool.groups`）：组名 + 工具数 + 组内工具名。 */
export interface ToolGroup {
  group: string
  count: number
  tools: string[]
}

/** 工具预检结果（`tool.dryRun`，与 `registry.dryRun` 同形）。 */
export interface ToolDryRunResult {
  ok: boolean
  tool: string
  valid: boolean
  error?: string
  gate: { ok: boolean; code: string; message: string }
  effects: string[]
  diff?: string
  risk?: { risk: string; reason: string }
  target?: string
}

/** 权限模板 id（`toolPermission.templates` / `applyTemplate`）。 */
export type PermissionTemplateId = 'dev' | 'office' | 'readonly' | 'audit'

/** 工作流校验结果（`workflow.validate`）。 */
export interface WorkflowValidation {
  ok: boolean
  spec?: Record<string, unknown>
  error?: string
}

/** 工作流历史版本（`workflow.history`）。 */
export interface WorkflowHistoryEntry {
  version: string
  nodes: unknown[]
  saved_at: number
}

/** 工具审批结果（与 `server/src/services/plans.ts` 的 `ApprovalOutcome` 同形）。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** 一条挂起的工具审批（`approval.pending` 返回的条目）。 */
export interface PendingApproval {
  approvalId: string
  sessionId: string
  toolName: string
  callId?: string
  reason?: string
  /** 触发审批的工具入参快照（审批页展示用，不在框架审批帧里）。 */
  arguments?: Record<string, unknown>
  /** 变更预览（P0-2）：write_file / edit_file 的 unified diff。 */
  diff?: string
  /** 副作用标签（overwrite-file / edit-file / execute-command / network-request …）。 */
  effects?: string[]
  /** 影响对象：文件路径 / 命令 / URL。 */
  target?: string
  /** 命令风险分级（仅 run_command / job_start）。 */
  risk?: { risk: string; reason: string }
  /** requested 帧的 rpcId：对话里的审批卡回执要原样带回。 */
  rpcId: string
  outcome?: ApprovalOutcome
  createdAt: number
  resolvedAt?: number
}

// ------------------------------------------------------------------ 目标

export type GoalPhase = 'active' | 'paused' | 'blocked' | 'budget-limited' | 'complete'

export interface GoalBlockReason {
  code: string
  message: string
}

/** 一次 mutation 后的完整目标快照（与框架 `GoalSnapshot` 同形）。 */
export interface GoalSnapshot {
  id: string
  revision: number
  objective: string
  phase: GoalPhase
  /** 仅 phase === 'blocked' 时出现。 */
  blockedReason?: GoalBlockReason
  maxGoalRounds: number
  /** A-1：任务 Token 预算（未设置时省略）。 */
  tokenBudget?: number
  /** A-1：本目标累计已用 token。 */
  tokensUsed: number
}

/** `goal` 投影的整值（`goal.current` 返回的 `projection`）。 */
export interface GoalProjection {
  goal: GoalSnapshot
  roundsStarted: number
  createdAt: number
  updatedAt: number
}

/** `goal.history` 的事件（`goal/change`）。 */
export interface GoalHistoryEvent {
  type: string
  seq: number
  time: number
  data: Record<string, unknown>
}

export interface GoalRef {
  id: string
  revision: number
}

// ------------------------------------------------------------------ 子智能体

export type SubagentMode = 'one-shot' | 'continuable'
export type SubagentActivity = 'running' | 'inactive'

export interface SubagentChildEntry {
  kind: 'child'
  id: string
  mode: SubagentMode
  activity: SubagentActivity
  hasChildren: boolean
  label?: string
}

export interface SubagentDiagnosticEntry {
  kind: 'diagnostic'
  id: string
  reason: 'corrupt' | 'unsupported' | 'unavailable'
}

export type SubagentListEntry = SubagentChildEntry | SubagentDiagnosticEntry

// ------------------------------------------------------------------ 传输

/** 一次 RPC 调用：`method` 是 `plan.*` / `task.*` / `tool.*` / `memory.*` 的 wire 名。 */
export type AgentCall = (method: string, payload?: unknown) => Promise<unknown>

let rpcSeq = 0

/** 裸 fetch 版 RPC（与框架的 WebApiClient 同协议）。 */
async function rawCall(apiBase: string, method: string, payload: unknown): Promise<unknown> {
  const rpcId = `wexora-agent-${Date.now()}-${++rpcSeq}`
  const base = apiBase.replace(/\/+$/, '')
  const response = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const full = (await response.json()) as {
    rpcId?: string
    result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
  }
  if (full.rpcId !== rpcId) throw new Error('rpcId mismatch')
  const result = full.result
  if (result === undefined || result.ok !== true) {
    throw new Error(result?.error?.message ?? result?.error?.code ?? '请求失败')
  }
  return result.value
}

/** 从 connection 服务抽出 RPC caller；不可用时返回 null。 */
export function agentCallFromConnection(connection: unknown): AgentCall | null {
  const rpc = (connection as { rpc?: { call?: unknown } } | undefined)?.rpc
  if (rpc === undefined || typeof rpc.call !== 'function') return null
  const call = rpc.call.bind(rpc) as (
    channel: string,
    endpoint: string,
    payload: unknown,
  ) => Promise<{ ok?: boolean; value?: unknown; error?: { message?: string } }>
  return async (method, payload) => {
    const result = await call('/api', method, payload)
    if (result?.ok !== true) throw new Error(result?.error?.message ?? `${method} 调用失败`)
    return result.value
  }
}

/** 从 connection 服务或 location.origin 构造 caller。 */
export function agentCallFromConnectionOrOrigin(connection: unknown): AgentCall | null {
  const fromConnection = agentCallFromConnection(connection)
  if (fromConnection !== null) return fromConnection
  const base = (connection as { api?: { resolveBase?: () => string } } | undefined)?.api
  const resolved = base?.resolveBase?.()
  const origin = resolved ?? (typeof location === 'undefined' ? '' : location.origin)
  if (origin.length === 0) return null
  return (method, payload) => rawCall(`${origin}/api`, method, payload)
}

// ------------------------------------------------------------------ 宿主面

/** 页面用到的全部宿主操作。 */
/** Agent 预设摘要（`agentPreset.list`）。 */
export interface AgentPresetSummary {
  id: string
  trust: string
  isDefault: boolean
  name?: string
  description?: string
  broken?: string
  format: string
  schema?: string
  root: string
  hasDocument: boolean
  compatible: boolean
  status?: 'draft' | 'pending' | 'published' | 'archived'
  version?: number
  publishedAt?: number
}

/** 预设完整文档（`agentPreset.read`）。 */
export interface AgentPresetDocument {
  agentPreset: string
  trust: string
  content: string
  format: string
  composition: string
  config: Record<string, unknown>
  layers: Record<string, string>
  name?: string
  description?: string
  broken?: string
  status?: 'draft' | 'pending' | 'published' | 'archived'
  version?: number
  versions: Array<{ version: number; at: number; by: string; hash: string; note?: string }>
}

export interface AgentPresetRootInfo {
  id: string
  label?: string
  path?: string
  writable?: boolean
  exists?: boolean
  [key: string]: unknown
}

export interface AgentPresetDryRun {
  agentPreset: string
  preset: string
  mounted: string | null
  ok: boolean
  checks: Array<{ id: string; ok: boolean; detail: string }>
  estimatedPromptTokens: number
  estimatedEvalTokens: number
  tools: { allow: string[]; deny: string[]; requireApproval: string[] }
  skills: { include: string[]; exclude: string[]; allowedTools: string[] }
  mcp: { servers: unknown[] }
  plugins: { enabled: string[] }
  limits: { maxTurns: number | null; maxCostUsd: number | null }
  evals: Array<{ id: string; prompt: string; expect?: string; tags: string[] }>
}

/** P3-1：预设 eval suite（与 presetGovernance.ts 同形）。 */
export interface PresetEvalCase {
  id: string
  prompt: string
  expect?: string
  tags?: string[]
  safety?: boolean
}

export interface PresetEvalSuite {
  id: string
  name: string
  cases: PresetEvalCase[]
  thresholds: {
    passRate: number
    maxAvgCostUsd: number
    maxTotalCostUsd?: number
    maxAvgLatencyMs: number
    maxToolDenialRate: number
  }
  model?: string
}

export interface PresetEvalResult {
  caseId: string
  prompt: string
  text: string
  score: number
  passed: boolean
  durationMs: number
  tokens?: number
  costUsd?: number
  toolCalls?: number
  deniedTools?: string[]
  error?: string
}

export interface PresetEvalRun {
  id: string
  presetId: string
  version: number
  suiteId: string
  mode: 'live' | 'offline'
  at: number
  ok: boolean
  reason?: string
  results: PresetEvalResult[]
  passed: number
  total: number
  passRate: number
  avgLatencyMs: number
  totalCostUsd: number
  avgCostUsd?: number
  toolDenialRate: number
}

export interface ModelCompareRow {
  provider: string
  model: string
  text: string
  durationMs: number
  tokens?: number
  ttftMs?: number
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
  cost?: number
  costMean?: number
  score?: number
  scoreMean?: number
  scoreStd?: number
  costPerPoint?: number
  judgeCostUsd?: number
  judgeReason?: string
  error?: string
}

export interface PresetCanaryState {
  presetId: string
  baselinePresetId: string
  percent: number
  enabled: boolean
  baselineVersion: number
  startedAt: number
  rolledBackAt?: number
  reason?: string
  autoRollback: {
    minSessions: number
    errorRateLimit: number
    maxAvgCostUsd: number
    maxAvgTurns: number
  }
}

export interface PresetTelemetryAggregate {
  presetId: string
  sessions: number
  avgTurns: number
  avgCostUsd: number
  totalTokens: number
  errorRate: number
  toolDenialRate: number
  failures: Array<{ reason: string; count: number }>
}

export interface PresetTelemetry {
  aggregates: PresetTelemetryAggregate[]
  recent: Array<{
    at: number
    presetId: string
    sessionId: string
    turn: number
    tokens: number
    costUsd: number
    error: boolean
    toolDenials: number
    failure?: string
  }>
}

export interface AgentHost {
  // 计划
  planCurrent(sessionId: string): Promise<PlanProjection | null>
  planHistory(sessionId: string): Promise<PlanHistoryEvent[]>
  planStart(input: {
    sessionId: string
    title: string
    summary?: string
    items?: Array<{ content: string; note?: string }>
  }): Promise<PlanProposal>
  planGet(sessionId: string, proposalId: string): Promise<PlanProposal>
  planAddItem(input: { sessionId: string; proposalId: string; content: string; note?: string }): Promise<PlanItem>
  planUpdateItem(input: {
    sessionId: string
    proposalId: string
    itemId: string
    status?: PlanItemStatus
    content?: string
    note?: string
  }): Promise<PlanItem>
  planRemoveItem(input: { sessionId: string; proposalId: string; itemId: string }): Promise<void>
  planApprove(input: { sessionId: string; proposalId: string; reason?: string }): Promise<PlanProposal>
  planReject(input: { sessionId: string; proposalId: string; reason?: string }): Promise<PlanProposal>
  planCancel(input: { sessionId: string; proposalId: string; reason?: string }): Promise<PlanProposal>
  // 任务
  taskList(sessionId: string): Promise<TaskItem[]>
  taskCreate(input: { sessionId: string; content: string; note?: string }): Promise<TaskItem>
  taskBoardList(scope?: 'workspace' | 'global', workspaceId?: string): Promise<TaskItem[]>
  taskBoardCreate(input: {
    content: string
    scope: 'workspace' | 'global'
    workspaceId?: string
    note?: string
    dueAt?: number
    priority?: 'low' | 'normal' | 'high'
  }): Promise<TaskItem>
  taskBoardUpdate(input: {
    taskId: string
    content?: string
    status?: TaskStatus
    note?: string
    dueAt?: number
    priority?: 'low' | 'normal' | 'high'
  }): Promise<TaskItem>
  taskBoardRemove(taskId: string): Promise<void>
  taskUpdate(input: { sessionId: string; taskId: string; content?: string; note?: string }): Promise<TaskItem>
  taskSetStatus(input: { sessionId: string; taskId: string; status: TaskStatus }): Promise<TaskItem>
  taskRemove(input: { sessionId: string; taskId: string }): Promise<void>
  // 工具
  toolList(): Promise<ToolView[]>
  toolGet(name: string): Promise<ToolView>
  toolSetEnabled(name: string, enabled: boolean): Promise<ToolView>
  toolGroups(): Promise<ToolGroup[]>
  toolDryRun(name: string, args: Record<string, unknown>): Promise<ToolDryRunResult>
  customToolCreate(input: { name: string; method: string; url: string; description?: string; category?: string; headers?: Record<string, string>; bodyTemplate?: string; inputSchema?: Record<string, unknown> }): Promise<{ id: string; name: string }>
  customToolRemove(id: string): Promise<boolean>
  toolTokenUsage(limit?: number): Promise<Array<{ name: string; calls: number; totalTokens: number; avgTokens: number; maxTokens: number }>>
  // 工具权限
  permissionList(): Promise<ToolPermissionView[]>
  permissionSet(name: string, mode: ToolPermissionMode): Promise<ToolPermissionView>
  permissionReset(name: string): Promise<ToolPermissionView>
  permissionTemplates(): Promise<PermissionTemplateId[]>
  permissionApplyTemplate(template: PermissionTemplateId): Promise<{ template: PermissionTemplateId; applied: number }>
  permissionListRules(): Promise<PermissionRule[]>
  permissionSuggestRule(input: {
    tool: string
    args?: Record<string, unknown>
    effect: 'allow' | 'ask' | 'deny'
  }): Promise<PermissionRule | null>
  permissionSetRule(input: {
    tool: string
    effect: 'allow' | 'ask' | 'deny'
    pattern: string
    field?: 'command' | 'path' | 'url' | 'query' | 'any'
    reason?: string
  }): Promise<PermissionRule>
  permissionRemoveRule(id: string): Promise<boolean>
  // 网络出站策略（P0-8）
  networkPolicyGet(): Promise<string[]>
  networkPolicySet(allowlist: string[]): Promise<string[]>
  // git 安全网（P0-3）
  gitStatus(): Promise<{
    available?: boolean
    reason?: string
    branch?: string
    ahead?: number
    behind?: number
    dirty?: boolean
    entries?: Array<{ code: string; path: string; staged: boolean }>
  }>
  gitDiff(path?: string): Promise<{ available?: boolean; diff?: string; reason?: string }>
  gitLog(limit?: number): Promise<{
    available?: boolean
    entries?: Array<{ hash: string; shortHash: string; author: string; time: number; subject: string }>
  }>
  gitCheckpoint(label: string): Promise<{ ref: string; hash: string } | undefined>
  gitRestore(paths: string[], ref?: string): Promise<string[]>
  // 上下文设置（P1-3 / P1-4）
  contextSettings(): Promise<{ keepReasoning: boolean; thinkingBudget: number; revision?: number }>
  setContextSettings(patch: {
    keepReasoning?: boolean
    thinkingBudget?: number
    revision?: number
  }): Promise<{ keepReasoning: boolean; thinkingBudget: number; revision?: number }>
  // 审计
  auditList(limit?: number, type?: string): Promise<AuditEntry[]>
  auditExport(): Promise<string>
  // 备份 / 恢复
  backupCreate(label?: string, includePlugins?: boolean, includeCredentials?: boolean): Promise<BackupSummary>
  backupList(): Promise<BackupSummary[]>
  backupRestore(id: string, includePlugins?: boolean, includeCredentials?: boolean): Promise<BackupSummary>
  backupRemove(id: string): Promise<boolean>
  // 工具审批
  approvalPending(sessionId: string): Promise<PendingApproval[]>
  approvalCancel(input: { sessionId: string; approvalId: string }): Promise<boolean>
  // 目标
  goalCurrent(sessionId: string): Promise<GoalProjection | null>
  goalHistory(sessionId: string): Promise<GoalHistoryEvent[]>
  goalCreate(input: { sessionId: string; objective: string; maxGoalRounds?: number }): Promise<GoalRef>
  goalEdit(input: { sessionId: string; ref: GoalRef; objective?: string; maxGoalRounds?: number }): Promise<GoalRef>
  goalPause(input: { sessionId: string; ref: GoalRef }): Promise<GoalRef>
  goalResume(input: { sessionId: string; ref: GoalRef }): Promise<GoalRef>
  goalComplete(input: { sessionId: string; ref: GoalRef }): Promise<GoalRef>
  goalClear(input: { sessionId: string; ref: GoalRef }): Promise<void>
  goalBlock(input: { sessionId: string; ref: GoalRef; reason: GoalBlockReason }): Promise<GoalRef>
  goalSetBudget(input: { sessionId: string; ref: GoalRef; tokenBudget: number }): Promise<GoalRef>
  // 子智能体
  subagentList(parentSessionId: string): Promise<SubagentListEntry[]>
  subagentInterrupt(input: { parentSessionId: string; childSessionId: string }): Promise<void>
  subagentTrace(childSessionId: string): Promise<{
    entry: { childSessionId: string; label: string; status: string }
    events: unknown[]
    toolCalls: Array<{ callId: string; name: string; arguments: unknown }>
    tokens: number
    cost: number
    budget: { budgetTokens?: number; budgetCost?: number }
  }>
  subagentPromote(childSessionId: string): Promise<void>
  /** P5-3：子智能体树（直接子 + 全部后代，带 depth）。 */
  subagentDescendants(parentSessionId: string): Promise<{
    entries: Array<{
      childSessionId: string
      parentSessionId: string
      depth: number
      label: string
      status: string
      mode: SubagentMode
      hasChildren: boolean
    }>
  }>
  /** P5-3：向子智能体追加一条消息（continuable）。 */
  subagentSend(input: { parentSessionId: string; childSessionId: string; message: string }): Promise<void>
  /** P5-3：子智能体向父会话回报。 */
  subagentReport(childSessionId: string, text: string): Promise<void>
  /** P5-3：按子智能体聚合用量（token / 成本 / 耗时 / 预算）。 */
  subagentUsage(parentSessionId: string): Promise<{
    agents: Array<{
      childSessionId: string
      label: string
      status: string
      tokens: number
      cost: number
      durationMs: number
      budget: { budgetTokens?: number; budgetCost?: number }
    }>
    totals: { agents: number; tokens: number; cost: number; durationMs: number; failed: number }
  }>
  // Agent 预设（P1-2 Agent Studio）
  presetList(): Promise<{ presets: AgentPresetSummary[]; authorable: boolean; hasDocument: boolean }>
  presetSelect(sessionId: string, id: string): Promise<{ agentPreset: string }>
  presetRoots(): Promise<{ roots: AgentPresetRootInfo[] }>
  presetRead(id: string): Promise<AgentPresetDocument>
  presetConfig(id: string): Promise<Record<string, unknown> | null>
  presetValidate(dsl: string, id?: string): Promise<{ ok: boolean; config: Record<string, unknown>; issues: string[] }>
  presetImport(dsl: string): Promise<{ agentPreset: string }>
  presetCopy(from: string, id: string, name?: string): Promise<{ agentPreset: string }>
  presetUpdate(id: string, patch: { name?: string; description?: string; content?: string; config?: unknown }): Promise<{ agentPreset: string; status: string; version: number }>
  presetRemove(id: string): Promise<void>
  presetPublish(id: string): Promise<{ agentPreset: string; version: number }>
  presetArchive(id: string): Promise<{ agentPreset: string }>
  presetRollback(id: string, version: number): Promise<{ agentPreset: string; version: number }>
  presetExport(id: string): Promise<{ dsl: string }>
  presetOpenDocument(id: string): Promise<{ opened: boolean; hasDocument: boolean; path: string }>
  presetDryRun(id: string): Promise<AgentPresetDryRun>
  // P3-1：预设治理（eval / 灰度 / 遥测）。
  presetEvalSuites(): Promise<{ suites: PresetEvalSuite[] }>
  presetEvalSuiteSave(input: {
    id?: string
    name?: string
    cases?: PresetEvalCase[]
    thresholds?: Partial<PresetEvalSuite['thresholds']>
  }): Promise<{ suite: PresetEvalSuite }>
  presetEvalRun(id: string, options?: { suiteId?: string; limit?: number }): Promise<PresetEvalRun>
  presetEvalRuns(id?: string, limit?: number): Promise<{ runs: PresetEvalRun[] }>
  presetPublishGate(id: string): Promise<{ ok: boolean; reason: string; run: PresetEvalRun | null }>
  presetCanarySet(input: {
    presetId: string
    baselinePresetId?: string
    percent: number
    enabled?: boolean
    autoRollback?: Partial<PresetCanaryState['autoRollback']>
  }): Promise<{ canary: PresetCanaryState }>
  presetCanaryStatus(id?: string): Promise<{ canaries: PresetCanaryState[] }>
  presetTelemetry(id?: string): Promise<PresetTelemetry>
  // 工作流
  workflowList(): Promise<Array<Record<string, unknown>>>
  workflowGet(id: string): Promise<Record<string, unknown>>
  workflowSave(workflow: Record<string, unknown>): Promise<Record<string, unknown>>
  workflowRun(id: string, inputs?: Record<string, unknown>, sessionId?: string): Promise<{ runId: string; status: string }>
  workflowRuns(id?: string): Promise<Array<Record<string, unknown>>>
  workflowRunGet(runId: string): Promise<Record<string, unknown> | null>
  workflowRunEvents(runId: string): Promise<unknown[]>
  /** P5-6：checkpoint 摘要（已完成 / 待执行 / 失败节点）。 */
  workflowCheckpoint(runId: string): Promise<{
    runId: string
    workflowId: string
    status: string
    savedAt: number
    total: number
    completed: string[]
    pending: string[]
    failed: string[]
  }>
  workflowTemplateList(): Promise<Array<{ id: string; name: string; description: string; tags: string[] }>>
  workflowTemplateApply(id: string): Promise<void>
  workflowValidate(workflow: Record<string, unknown>): Promise<WorkflowValidation>
  workflowResume(runId: string): Promise<Record<string, unknown>>
  workflowHistory(id: string): Promise<WorkflowHistoryEntry[]>
  workflowRollback(id: string, version: string): Promise<Record<string, unknown>>
  workflowRemove(id: string): Promise<void>
  // 可观测性 / 评估
  usageSummary(): Promise<{
    totalInputTokens: number
    totalOutputTokens: number
    totalCost: number
    byModel: Array<{ provider: string; model: string; inputTokens: number; outputTokens: number; cost: number; calls: number }>
    bySession: Array<{ sessionId: string; cost: number; calls: number }>
  }>
  metricsSnapshot(): Promise<{
    uptimeSec: number
    heapUsedMb: number
    rssMb: number
    eventLoopLagMs: number
    turns: { total: number; errors: number; errorRate: number; avgDurationMs: number; p95DurationMs: number; totalTokens: number }
    errors: Array<{ type: string; count: number }>
  }>
  auditSummary(): Promise<{ total: number; byType: Array<{ type: string; count: number }>; byOutcome: Array<{ outcome: string; count: number }>; last24h: number }>
  crashList(limit?: number): Promise<Array<{ id: string; message: string; at: number }>>
  feedbackStats(): Promise<{ total: number; up: number; down: number; withComment: number }>
  evalRun(provider: string, model: string, limit?: number): Promise<{ passed: number; total: number; passRate: number }>
  modelCompareRun(
    prompt: string,
    models: Array<{ provider: string; model: string }>,
    options?: { repeats?: number; expect?: string; timeoutMs?: number; judge?: { mode: 'expect' | 'llm'; rubric?: string } },
  ): Promise<ModelCompareRow[]>
  llmModels(): Promise<Array<{ provider: string; model: string; label?: string }>>
  // 会话 trace
  sessionTrace(sessionId: string, limit?: number): Promise<{
    sessionId: string
    title: string
    events: Array<{ seq: number; time: number; type: string; data: unknown }>
    truncated: boolean
  }>
  // 记忆
  memoryList(input: { scope: MemoryScope; scopeId?: string; limit?: number }): Promise<{ items: MemoryEntry[]; total: number }>
  memorySearch(input: { text?: string; sessionId?: string; workspaceId?: string; globalOnly?: boolean; limit?: number }): Promise<{ items: MemoryEntry[]; tokens: number }>
  memoryRemember(input: { text: string; scope: MemoryScope; scopeId?: string; tags?: string[] }): Promise<MemoryEntry>
  memoryUpdate(id: string, patch: { text?: string; tags?: string[]; weight?: number }): Promise<MemoryEntry>
  memoryForget(id: string): Promise<boolean>
  memoryPrompt(input: { sessionId?: string; workspaceId?: string; text?: string; limit?: number }): Promise<{ prompt: string; tokens: number }>
  memoryResetStats(): Promise<number>
}

/** 组装宿主面。`call` 为 null 时所有操作都会抛「后端未就绪」。 */
export function buildAgentHost(call: AgentCall | null): AgentHost {
  const guard = (): AgentCall => {
    if (call === null) throw new Error('backend-unavailable')
    return call
  }
  return {
    // -------------------------------------------------------------- 计划
    async planCurrent(sessionId) {
      const value = (await guard()('plan.current', { sessionId })) as { projection?: PlanProjection | null } | undefined
      return value?.projection ?? null
    },
    async planHistory(sessionId) {
      const value = (await guard()('plan.history', { sessionId })) as { events?: PlanHistoryEvent[] } | undefined
      const events = value?.events
      return Array.isArray(events) ? events : []
    },
    async planStart(input) {
      const value = (await guard()('plan.start', input)) as { proposal?: PlanProposal } | undefined
      if (value?.proposal === undefined) throw new Error('plan.start 未返回提案')
      return value.proposal
    },
    async planGet(sessionId, proposalId) {
      const value = (await guard()('plan.get', { sessionId, proposalId })) as { proposal?: PlanProposal } | undefined
      if (value?.proposal === undefined) throw new Error('plan.get 未返回提案')
      return value.proposal
    },
    async planAddItem(input) {
      // 后端 `plan.addItem` 的事项在嵌套的 `item` 字段里（与 plan.start 的
      // `items[]` 同形），不是平铺的 `content`。
      const value = (await guard()('plan.addItem', {
        sessionId: input.sessionId,
        proposalId: input.proposalId,
        item: {
          content: input.content,
          ...(input.note === undefined ? {} : { note: input.note }),
        },
      })) as { item?: PlanItem } | undefined
      if (value?.item === undefined) throw new Error('plan.addItem 未返回事项')
      return value.item
    },
    async planUpdateItem(input) {
      const value = (await guard()('plan.updateItem', input)) as { item?: PlanItem } | undefined
      if (value?.item === undefined) throw new Error('plan.updateItem 未返回事项')
      return value.item
    },
    async planRemoveItem(input) {
      await guard()('plan.removeItem', input)
    },
    async planApprove(input) {
      const value = (await guard()('plan.approve', input)) as { proposal?: PlanProposal } | undefined
      if (value?.proposal === undefined) throw new Error('plan.approve 未返回提案')
      return value.proposal
    },
    async planReject(input) {
      const value = (await guard()('plan.reject', input)) as { proposal?: PlanProposal } | undefined
      if (value?.proposal === undefined) throw new Error('plan.reject 未返回提案')
      return value.proposal
    },
    async planCancel(input) {
      const value = (await guard()('plan.cancel', input)) as { proposal?: PlanProposal } | undefined
      if (value?.proposal === undefined) throw new Error('plan.cancel 未返回提案')
      return value.proposal
    },
    // -------------------------------------------------------------- 任务
    async taskList(sessionId) {
      const value = (await guard()('task.list', { sessionId })) as { tasks?: TaskItem[] } | undefined
      const tasks = value?.tasks
      return Array.isArray(tasks) ? tasks : []
    },
    async taskCreate(input) {
      // 后端 `task.create` 返回 `{ task }`（与 plan.* 的 `{ proposal }` 同惯例）。
      const value = (await guard()('task.create', input)) as { task?: TaskItem } | undefined
      if (value?.task === undefined) throw new Error('task.create 未返回任务')
      return value.task
    },
    async taskBoardList(scope, workspaceId) {
      const value = (await guard()('taskBoard.list', {
        ...(scope === undefined ? {} : { scope }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
      })) as { tasks?: TaskItem[] } | undefined
      return Array.isArray(value?.tasks) ? value.tasks : []
    },
    async taskBoardCreate(input) {
      const value = (await guard()('taskBoard.create', input)) as { task?: TaskItem } | undefined
      if (value?.task === undefined) throw new Error('taskBoard.create 未返回任务')
      return value.task
    },
    async taskBoardUpdate(input) {
      const value = (await guard()('taskBoard.update', input)) as { task?: TaskItem } | undefined
      if (value?.task === undefined) throw new Error('taskBoard.update 未返回任务')
      return value.task
    },
    async taskBoardRemove(taskId) {
      await guard()('taskBoard.remove', { taskId })
    },
    async taskUpdate(input) {
      const value = (await guard()('task.update', input)) as { task?: TaskItem } | undefined
      if (value?.task === undefined) throw new Error('task.update 未返回任务')
      return value.task
    },
    async taskSetStatus(input) {
      const value = (await guard()('task.setStatus', input)) as { task?: TaskItem } | undefined
      if (value?.task === undefined) throw new Error('task.setStatus 未返回任务')
      return value.task
    },
    async taskRemove(input) {
      await guard()('task.remove', input)
    },
    // -------------------------------------------------------------- 工具
    async toolList() {
      const value = (await guard()('tool.list', {})) as { tools?: ToolView[] } | undefined
      const tools = value?.tools
      return Array.isArray(tools) ? tools : []
    },
    async toolGet(name) {
      const value = (await guard()('tool.get', { name })) as { tool?: ToolView } | undefined
      if (value?.tool === undefined) throw new Error('tool.get 未返回工具')
      return value.tool
    },
    async toolSetEnabled(name, enabled) {
      const value = (await guard()('tool.setEnabled', { name, enabled })) as { tool?: ToolView } | undefined
      if (value?.tool === undefined) throw new Error('tool.setEnabled 未返回工具')
      return value.tool
    },
    async toolGroups() {
      const value = (await guard()('tool.groups', {})) as { groups?: ToolGroup[] } | undefined
      const groups = value?.groups
      return Array.isArray(groups) ? groups : []
    },
    async toolDryRun(name, args) {
      return (await guard()('tool.dryRun', { name, args })) as ToolDryRunResult
    },
    async customToolCreate(input) {
      const value = (await guard()('customTool.create', input)) as { tool?: { id: string; name: string } } | undefined
      if (value?.tool === undefined) throw new Error('customTool.create 未返回工具')
      return value.tool
    },
    async customToolRemove(id) {
      const value = (await guard()('customTool.remove', { id })) as { removed?: boolean } | undefined
      return value?.removed === true
    },
    async toolTokenUsage(limit) {
      const value = (await guard()('tool.tokenUsage', { limit: limit ?? 10 })) as {
        tools?: Array<{ name: string; calls: number; totalTokens: number; avgTokens: number; maxTokens: number }>
      } | undefined
      return Array.isArray(value?.tools) ? value.tools : []
    },
    // -------------------------------------------------------------- 工具权限
    async permissionList() {
      const value = (await guard()('toolPermission.list', {})) as { permissions?: ToolPermissionView[] } | undefined
      const permissions = value?.permissions
      return Array.isArray(permissions) ? permissions : []
    },
    async permissionSet(name, mode) {
      const value = (await guard()('toolPermission.set', { name, mode })) as { permission?: ToolPermissionView } | undefined
      if (value?.permission === undefined) throw new Error('toolPermission.set 未返回权限')
      return value.permission
    },
    async permissionReset(name) {
      const value = (await guard()('toolPermission.reset', { name })) as { permission?: ToolPermissionView } | undefined
      if (value?.permission === undefined) throw new Error('toolPermission.reset 未返回权限')
      return value.permission
    },
    async permissionTemplates() {
      const value = (await guard()('toolPermission.templates', {})) as { templates?: PermissionTemplateId[] } | undefined
      const templates = value?.templates
      return Array.isArray(templates) ? templates : []
    },
    async permissionApplyTemplate(template) {
      return (await guard()('toolPermission.applyTemplate', { template })) as {
        template: PermissionTemplateId
        applied: number
      }
    },
    async permissionListRules() {
      const value = (await guard()('toolPermission.listRules', {})) as { rules?: PermissionRule[] } | undefined
      return Array.isArray(value?.rules) ? value.rules : []
    },
    async permissionSuggestRule(input) {
      const value = (await guard()('toolPermission.suggestRule', input)) as
        | { suggestion?: PermissionRule | null }
        | undefined
      return value?.suggestion ?? null
    },
    async permissionSetRule(input) {
      const value = (await guard()('toolPermission.setRule', input)) as { rule?: PermissionRule } | undefined
      if (value?.rule === undefined) throw new Error('toolPermission.setRule 未返回规则')
      return value.rule
    },
    async permissionRemoveRule(id) {
      const value = (await guard()('toolPermission.removeRule', { id })) as { removed?: boolean } | undefined
      return value?.removed === true
    },
    // ---------------------------------------------------------- 网络出站策略
    async networkPolicyGet() {
      const value = (await guard()('networkPolicy.get', {})) as { allowlist?: string[] } | undefined
      return Array.isArray(value?.allowlist) ? value.allowlist : []
    },
    async networkPolicySet(allowlist) {
      const value = (await guard()('networkPolicy.set', { allowlist })) as { allowlist?: string[] } | undefined
      return Array.isArray(value?.allowlist) ? value.allowlist : []
    },
    // ---------------------------------------------------------- git 安全网（P0-3）
    async gitStatus() {
      const value = (await guard()('git.status', {})) as
        | {
            available?: boolean
            reason?: string
            branch?: string
            ahead?: number
            behind?: number
            dirty?: boolean
            entries?: Array<{ code: string; path: string; staged: boolean }>
          }
        | undefined
      return value ?? { available: false, reason: 'unknown' }
    },
    async gitDiff(path) {
      const value = (await guard()('git.diff', path === undefined ? {} : { path })) as
        | { available?: boolean; diff?: string; reason?: string }
        | undefined
      return value ?? { available: false }
    },
    async gitLog(limit = 20) {
      const value = (await guard()('git.log', { limit })) as
        | { available?: boolean; entries?: Array<{ hash: string; shortHash: string; author: string; time: number; subject: string }> }
        | undefined
      return value ?? { available: false }
    },
    async gitCheckpoint(label) {
      const value = (await guard()('git.checkpoint', { label })) as { checkpoint?: { ref: string; hash: string } } | undefined
      return value?.checkpoint
    },
    async gitRestore(paths, ref) {
      const value = (await guard()('git.restore', { paths, ...(ref === undefined ? {} : { ref }) })) as
        | { restored?: string[] }
        | undefined
      return value?.restored ?? []
    },
    async contextSettings() {
      const value = (await guard()('settings.describe', {})) as
        | { namespaces?: Array<{ ns?: string; value?: unknown; revision?: number }> }
        | undefined
      const entry = value?.namespaces?.find((item) => item.ns === 'agent-context')
      const raw = (entry?.value ?? {}) as { keepReasoning?: unknown; thinkingBudget?: unknown }
      return {
        keepReasoning: raw.keepReasoning === true,
        thinkingBudget: typeof raw.thinkingBudget === 'number' ? raw.thinkingBudget : 0,
        revision: entry?.revision,
      }
    },
    async setContextSettings(patch) {
      const ops: Array<{ op: 'set'; path: string[]; value: unknown }> = []
      if (patch.keepReasoning !== undefined) ops.push({ op: 'set', path: ['keepReasoning'], value: patch.keepReasoning })
      if (patch.thinkingBudget !== undefined) ops.push({ op: 'set', path: ['thinkingBudget'], value: patch.thinkingBudget })
      if (ops.length === 0) return this.contextSettings()
      await guard()('settings.mutate', {
        ns: 'agent-context',
        ops,
        ...(patch.revision === undefined ? {} : { expectedRevision: patch.revision }),
      })
      return this.contextSettings()
    },
    // -------------------------------------------------------------- 审计
    async auditList(limit = 200, type) {
      const value = (await guard()('audit.list', {
        limit,
        ...(type === undefined ? {} : { type }),
      })) as { entries?: AuditEntry[] } | undefined
      return Array.isArray(value?.entries) ? value.entries : []
    },
    async auditExport() {
      const value = (await guard()('audit.export', {})) as { text?: string } | undefined
      return typeof value?.text === 'string' ? value.text : ''
    },
    // -------------------------------------------------------------- 备份 / 恢复
    async backupCreate(label, includePlugins, includeCredentials) {
      const value = (await guard()('backup.create', {
        ...(label === undefined ? {} : { label }),
        ...(includePlugins === true ? { includePlugins: true } : {}),
        ...(includeCredentials === false ? { includeCredentials: false } : {}),
      })) as BackupSummary | undefined
      if (value === undefined) throw new Error('backup.create 未返回摘要')
      return value
    },
    async backupList() {
      const value = (await guard()('backup.list', {})) as { backups?: BackupSummary[] } | undefined
      return Array.isArray(value?.backups) ? value.backups : []
    },
    async backupRestore(id, includePlugins, includeCredentials) {
      const value = (await guard()('backup.restore', {
        id,
        ...(includePlugins === true ? { includePlugins: true } : {}),
        ...(includeCredentials === false ? { includeCredentials: false } : {}),
      })) as { safety?: BackupSummary } | undefined
      if (value?.safety === undefined) throw new Error('backup.restore 未返回安全快照')
      return value.safety
    },
    async backupRemove(id) {
      const value = (await guard()('backup.remove', { id })) as { removed?: boolean } | undefined
      return value?.removed === true
    },
    // -------------------------------------------------------------- 工具审批
    async approvalPending(sessionId) {
      const value = (await guard()('approval.pending', { sessionId })) as { approvals?: PendingApproval[] } | undefined
      const approvals = value?.approvals
      return Array.isArray(approvals) ? approvals : []
    },
    async approvalCancel(input) {
      const value = (await guard()('approval.cancel', input)) as { accepted?: boolean } | undefined
      return value?.accepted === true
    },
    // -------------------------------------------------------------- 目标
    async goalCurrent(sessionId) {
      const value = (await guard()('goal.current', { sessionId })) as { projection?: GoalProjection | null } | undefined
      return value?.projection ?? null
    },
    async goalHistory(sessionId) {
      const value = (await guard()('goal.history', { sessionId })) as { events?: GoalHistoryEvent[] } | undefined
      const events = value?.events
      return Array.isArray(events) ? events : []
    },
    async goalCreate(input) {
      const value = (await guard()('goal.create', input)) as { ref?: GoalRef } | undefined
      if (value?.ref === undefined) throw new Error('goal.create 未返回 ref')
      return value.ref
    },
    async goalEdit(input) {
      const value = (await guard()('goal.edit', input)) as { ref?: GoalRef } | undefined
      if (value?.ref === undefined) throw new Error('goal.edit 未返回 ref')
      return value.ref
    },
    async goalPause(input) {
      const value = (await guard()('goal.pause', input)) as { ref?: GoalRef } | undefined
      if (value?.ref === undefined) throw new Error('goal.pause 未返回 ref')
      return value.ref
    },
    async goalResume(input) {
      const value = (await guard()('goal.resume', input)) as { ref?: GoalRef } | undefined
      if (value?.ref === undefined) throw new Error('goal.resume 未返回 ref')
      return value.ref
    },
    async goalComplete(input) {
      const value = (await guard()('goal.complete', input)) as { ref?: GoalRef } | undefined
      if (value?.ref === undefined) throw new Error('goal.complete 未返回 ref')
      return value.ref
    },
    async goalClear(input) {
      await guard()('goal.clear', input)
    },
    async goalBlock(input) {
      const value = (await guard()('goal.block', input)) as { ref?: GoalRef } | undefined
      if (value?.ref === undefined) throw new Error('goal.block 未返回 ref')
      return value.ref
    },
    async goalSetBudget(input) {
      const value = (await guard()('goal.setBudget', input)) as { ref?: GoalRef } | undefined
      if (value?.ref === undefined) throw new Error('goal.setBudget 未返回 ref')
      return value.ref
    },
    // -------------------------------------------------------------- 子智能体
    async subagentList(parentSessionId) {
      const value = (await guard()('subagent.list', { parentSessionId })) as { entries?: SubagentListEntry[] } | undefined
      const entries = value?.entries
      return Array.isArray(entries) ? entries : []
    },
    async subagentInterrupt(input) {
      // `subagent.interrupt` 只接受 continuable 子会话（wire 要求 mode）。
      await guard()('subagent.interrupt', {
        parentSessionId: input.parentSessionId,
        childSessionId: input.childSessionId,
        mode: 'continuable',
      })
    },
    async subagentTrace(childSessionId) {
      const value = (await guard()('subagent.trace', { childSessionId })) as {
        entry?: { childSessionId: string; label: string; status: string }
        events?: unknown[]
        toolCalls?: Array<{ callId: string; name: string; arguments: unknown }>
        tokens?: number
        cost?: number
        budget?: { budgetTokens?: number; budgetCost?: number }
      } | undefined
      if (value?.entry === undefined) throw new Error('subagent.trace 未返回条目')
      return {
        entry: value.entry,
        events: Array.isArray(value.events) ? value.events : [],
        toolCalls: Array.isArray(value.toolCalls) ? value.toolCalls : [],
        tokens: typeof value.tokens === 'number' ? value.tokens : 0,
        cost: typeof value.cost === 'number' ? value.cost : 0,
        budget: value.budget ?? {},
      }
    },
    async subagentPromote(childSessionId) {
      await guard()('subagent.promote', { childSessionId })
    },
    async subagentDescendants(parentSessionId) {
      const value = (await guard()('subagent.descendants', { parentSessionId })) as
        | { entries?: Array<Record<string, unknown>> }
        | undefined
      const entries = Array.isArray(value?.entries) ? value.entries : []
      return {
        entries: entries.map((item) => ({
          childSessionId: String(item.childSessionId ?? ''),
          parentSessionId: String(item.parentSessionId ?? ''),
          depth: typeof item.depth === 'number' ? item.depth : 1,
          label: String(item.label ?? ''),
          status: String(item.status ?? ''),
          mode: item.mode === 'one-shot' ? ('one-shot' as const) : ('continuable' as const),
          hasChildren: item.hasChildren === true,
        })),
      }
    },
    async subagentSend(input) {
      await guard()('subagent.send', {
        parentSessionId: input.parentSessionId,
        childSessionId: input.childSessionId,
        content: [{ type: 'text', text: input.message }],
      })
    },
    async subagentReport(childSessionId, text) {
      await guard()('subagent.report', { childSessionId, text })
    },
    async subagentUsage(parentSessionId) {
      const value = (await guard()('subagent.usage', { parentSessionId })) as
        | {
            agents?: Array<Record<string, unknown>>
            totals?: { agents?: number; tokens?: number; cost?: number; durationMs?: number; failed?: number }
          }
        | undefined
      const agents = Array.isArray(value?.agents) ? value.agents : []
      return {
        agents: agents.map((item) => ({
          childSessionId: String(item.childSessionId ?? ''),
          label: String(item.label ?? ''),
          status: String(item.status ?? ''),
          tokens: typeof item.tokens === 'number' ? item.tokens : 0,
          cost: typeof item.cost === 'number' ? item.cost : 0,
          durationMs: typeof item.durationMs === 'number' ? item.durationMs : 0,
          budget:
            item.budget !== null && typeof item.budget === 'object'
              ? (item.budget as { budgetTokens?: number; budgetCost?: number })
              : {},
        })),
        totals: {
          agents: typeof value?.totals?.agents === 'number' ? value.totals.agents : agents.length,
          tokens: typeof value?.totals?.tokens === 'number' ? value.totals.tokens : 0,
          cost: typeof value?.totals?.cost === 'number' ? value.totals.cost : 0,
          durationMs: typeof value?.totals?.durationMs === 'number' ? value.totals.durationMs : 0,
          failed: typeof value?.totals?.failed === 'number' ? value.totals.failed : 0,
        },
      }
    },
    // -------------------------------------------------------------- 工作流
    async workflowList() {
      const value = (await guard()('workflow.list', {})) as { workflows?: Array<Record<string, unknown>> } | undefined
      return Array.isArray(value?.workflows) ? value.workflows : []
    },
    async workflowGet(id) {
      const value = (await guard()('workflow.get', { id })) as Record<string, unknown> | undefined
      if (value === undefined) throw new Error('workflow.get 未返回工作流')
      return value
    },
    async workflowSave(workflow) {
      const value = (await guard()('workflow.save', { workflow, overwrite: true })) as
        | Record<string, unknown>
        | undefined
      if (value === undefined) throw new Error('workflow.save 未返回工作流')
      return value
    },
    async workflowRun(id, inputs, sessionId) {
      const value = (await guard()('workflow.run', {
        id,
        inputs: inputs ?? {},
        ...(sessionId === undefined ? {} : { sessionId }),
      })) as
        | { runId?: string; status?: string }
        | undefined
      if (value?.runId === undefined) throw new Error('workflow.run 未返回 runId')
      return { runId: value.runId, status: value.status ?? 'running' }
    },
    async workflowRuns(id) {
      const value = (await guard()('workflow.runs', id === undefined ? {} : { id })) as
        | { runs?: Array<Record<string, unknown>> }
        | undefined
      return Array.isArray(value?.runs) ? value.runs : []
    },
    async workflowRunGet(runId) {
      const value = (await guard()('workflow.runGet', { runId })) as Record<string, unknown> | undefined
      return value ?? null
    },
    async workflowRunEvents(runId) {
      const value = (await guard()('workflow.runEvents', { runId })) as { events?: unknown[] } | undefined
      return Array.isArray(value?.events) ? value.events : []
    },
    async workflowCheckpoint(runId) {
      const value = (await guard()('workflow.checkpoint', { runId })) as
        | {
            runId?: string
            workflowId?: string
            status?: string
            savedAt?: number
            total?: number
            completed?: string[]
            pending?: string[]
            failed?: string[]
          }
        | undefined
      if (value === undefined) throw new Error('workflow.checkpoint 未返回结果')
      return {
        runId: String(value.runId ?? runId),
        workflowId: String(value.workflowId ?? ''),
        status: String(value.status ?? ''),
        savedAt: typeof value.savedAt === 'number' ? value.savedAt : 0,
        total: typeof value.total === 'number' ? value.total : 0,
        completed: Array.isArray(value.completed) ? value.completed : [],
        pending: Array.isArray(value.pending) ? value.pending : [],
        failed: Array.isArray(value.failed) ? value.failed : [],
      }
    },
    async workflowTemplateList() {
      const value = (await guard()('workflowTemplate.list', {})) as
        | { templates?: Array<{ id: string; name: string; description: string; tags: string[] }> }
        | undefined
      return Array.isArray(value?.templates) ? value.templates : []
    },
    async workflowTemplateApply(id) {
      await guard()('workflowTemplate.apply', { id })
    },
    async workflowValidate(workflow) {
      return (await guard()('workflow.validate', { workflow })) as WorkflowValidation
    },
    async workflowResume(runId) {
      return (await guard()('workflow.resume', { runId })) as Record<string, unknown>
    },
    async workflowHistory(id) {
      const value = (await guard()('workflow.history', { id })) as { history?: WorkflowHistoryEntry[] } | undefined
      const history = value?.history
      return Array.isArray(history) ? history : []
    },
    async workflowRollback(id, version) {
      const value = (await guard()('workflow.rollback', { id, version })) as { workflow?: Record<string, unknown> } | undefined
      if (value?.workflow === undefined) throw new Error('workflow.rollback 未返回工作流')
      return value.workflow
    },
    async workflowRemove(id) {
      await guard()('workflow.remove', { id })
    },
    // -------------------------------------------------------------- 可观测性 / 评估
    async usageSummary() {
      const value = (await guard()('usage.summary', {})) as Awaited<ReturnType<AgentHost['usageSummary']>> | undefined
      return value ?? { totalInputTokens: 0, totalOutputTokens: 0, totalCost: 0, byModel: [], bySession: [] }
    },
    async metricsSnapshot() {
      const value = (await guard()('metrics.snapshot', {})) as Awaited<ReturnType<AgentHost['metricsSnapshot']>> | undefined
      return value ?? {
        uptimeSec: 0,
        heapUsedMb: 0,
        rssMb: 0,
        eventLoopLagMs: 0,
        turns: { total: 0, errors: 0, errorRate: 0, avgDurationMs: 0, p95DurationMs: 0, totalTokens: 0 },
        errors: [],
      }
    },
    async auditSummary() {
      const value = (await guard()('audit.summary', {})) as Awaited<ReturnType<AgentHost['auditSummary']>> | undefined
      return value ?? { total: 0, byType: [], byOutcome: [], last24h: 0 }
    },
    async crashList(limit = 100) {
      const value = (await guard()('crash.list', { limit })) as { crashes?: Array<{ id: string; message: string; at: number }> } | undefined
      return Array.isArray(value?.crashes) ? value.crashes : []
    },
    async feedbackStats() {
      const value = (await guard()('feedback.stats', {})) as Awaited<ReturnType<AgentHost['feedbackStats']>> | undefined
      return value ?? { total: 0, up: 0, down: 0, withComment: 0 }
    },
    // -------------------------------------------------------------- Agent 预设
    async presetSelect(sessionId, id) {
      const value = (await guard()('agentPreset.select', { sessionId, agentPreset: id })) as
        | { agentPreset?: string }
        | undefined
      if (value?.agentPreset === undefined) throw new Error('agentPreset.select 未返回预设')
      return { agentPreset: value.agentPreset }
    },
    async presetList() {
      const value = (await guard()('agentPreset.list', {})) as
        | { presets?: AgentPresetSummary[]; authorable?: boolean; hasDocument?: boolean }
        | undefined
      return {
        presets: Array.isArray(value?.presets) ? value.presets : [],
        authorable: value?.authorable === true,
        hasDocument: value?.hasDocument === true,
      }
    },
    async presetRoots() {
      const value = (await guard()('agentPreset.roots', {})) as { roots?: AgentPresetRootInfo[] } | undefined
      return { roots: Array.isArray(value?.roots) ? value.roots : [] }
    },
    async presetRead(id) {
      const value = (await guard()('agentPreset.read', { agentPreset: id })) as AgentPresetDocument | undefined
      if (value === undefined) throw new Error('agentPreset.read 未返回预设')
      return { ...value, versions: Array.isArray(value.versions) ? value.versions : [] }
    },
    async presetConfig(id) {
      const value = (await guard()('agentPreset.config', { agentPreset: id })) as { config?: Record<string, unknown> | null } | undefined
      return value?.config ?? null
    },
    async presetValidate(dsl, id) {
      const value = (await guard()('agentPreset.validate', { dsl, ...(id === undefined ? {} : { id }) })) as
        | { ok?: boolean; config?: Record<string, unknown>; issues?: string[] }
        | undefined
      return { ok: value?.ok === true, config: value?.config ?? {}, issues: value?.issues ?? [] }
    },
    async presetImport(dsl) {
      const value = (await guard()('agentPreset.import', { dsl })) as { agentPreset?: string } | undefined
      if (value?.agentPreset === undefined) throw new Error('agentPreset.import 未返回 id')
      return { agentPreset: value.agentPreset }
    },
    async presetCopy(from, id, name) {
      const value = (await guard()('agentPreset.copy', { from, agentPreset: id, ...(name === undefined ? {} : { name }) })) as { agentPreset?: string } | undefined
      if (value?.agentPreset === undefined) throw new Error('agentPreset.copy 未返回 id')
      return { agentPreset: value.agentPreset }
    },
    async presetUpdate(id, patch) {
      const value = (await guard()('agentPreset.update', { agentPreset: id, ...patch })) as
        | { agentPreset?: string; status?: string; version?: number }
        | undefined
      return { agentPreset: value?.agentPreset ?? id, status: value?.status ?? 'draft', version: value?.version ?? 0 }
    },
    async presetRemove(id) {
      await guard()('agentPreset.remove', { agentPreset: id })
    },
    async presetPublish(id) {
      const value = (await guard()('agentPreset.publish', { agentPreset: id })) as
        | { agentPreset?: string; version?: number }
        | undefined
      return { agentPreset: value?.agentPreset ?? id, version: value?.version ?? 0 }
    },
    async presetArchive(id) {
      const value = (await guard()('agentPreset.archive', { agentPreset: id })) as { agentPreset?: string } | undefined
      return { agentPreset: value?.agentPreset ?? id }
    },
    async presetRollback(id, version) {
      const value = (await guard()('agentPreset.rollback', { agentPreset: id, version })) as
        | { agentPreset?: string; version?: number }
        | undefined
      return { agentPreset: value?.agentPreset ?? id, version: value?.version ?? version }
    },
    async presetExport(id) {
      const value = (await guard()('agentPreset.export', { agentPreset: id })) as { dsl?: string } | undefined
      return { dsl: value?.dsl ?? '' }
    },
    async presetOpenDocument(id) {
      const value = (await guard()('agentPreset.openDocument', { agentPreset: id })) as
        | { opened?: boolean; hasDocument?: boolean; path?: string }
        | undefined
      return { opened: value?.opened === true, hasDocument: value?.hasDocument === true, path: value?.path ?? '' }
    },
    async presetDryRun(id) {
      const value = (await guard()('agentPreset.dryRun', { agentPreset: id })) as AgentPresetDryRun | undefined
      if (value === undefined) throw new Error('agentPreset.dryRun 未返回结果')
      return value
    },
    // ---------------------------------------------------------- P3-1 预设治理
    async presetEvalSuites() {
      const value = (await guard()('agentPreset.evalSuites', {})) as { suites?: PresetEvalSuite[] } | undefined
      return { suites: Array.isArray(value?.suites) ? value.suites : [] }
    },
    async presetEvalSuiteSave(input) {
      const value = (await guard()('agentPreset.evalSuiteSave', input)) as { suite?: PresetEvalSuite } | undefined
      if (value?.suite === undefined) throw new Error('agentPreset.evalSuiteSave 未返回 suite')
      return { suite: value.suite }
    },
    async presetEvalRun(id, options) {
      const value = (await guard()('agentPreset.evalRun', {
        agentPreset: id,
        ...(options?.suiteId === undefined ? {} : { suiteId: options.suiteId }),
        ...(options?.limit === undefined ? {} : { limit: options.limit }),
      })) as PresetEvalRun | undefined
      if (value === undefined) throw new Error('agentPreset.evalRun 未返回结果')
      return value
    },
    async presetEvalRuns(id, limit = 20) {
      const value = (await guard()('agentPreset.evalRuns', {
        ...(id === undefined ? {} : { agentPreset: id }),
        limit,
      })) as { runs?: PresetEvalRun[] } | undefined
      return { runs: Array.isArray(value?.runs) ? value.runs : [] }
    },
    async presetPublishGate(id) {
      const value = (await guard()('agentPreset.publishGate', { agentPreset: id })) as
        | { ok?: boolean; reason?: string; run?: PresetEvalRun | null }
        | undefined
      return { ok: value?.ok === true, reason: value?.reason ?? '', run: value?.run ?? null }
    },
    async presetCanarySet(input) {
      const value = (await guard()('agentPreset.canarySet', input)) as { canary?: PresetCanaryState } | undefined
      if (value?.canary === undefined) throw new Error('agentPreset.canarySet 未返回 canary')
      return { canary: value.canary }
    },
    async presetCanaryStatus(id) {
      const value = (await guard()('agentPreset.canaryStatus', id === undefined ? {} : { presetId: id })) as
        | { canaries?: PresetCanaryState[] }
        | undefined
      return { canaries: Array.isArray(value?.canaries) ? value.canaries : [] }
    },
    async presetTelemetry(id) {
      const value = (await guard()('agentPreset.telemetry', id === undefined ? {} : { presetId: id })) as
        | PresetTelemetry
        | undefined
      return { aggregates: value?.aggregates ?? [], recent: value?.recent ?? [] }
    },
    async evalRun(provider, model, limit) {
      const value = (await guard()('eval.run', { provider, model, ...(limit === undefined ? {} : { limit }) })) as
        | { passed?: number; total?: number; passRate?: number }
        | undefined
      return { passed: value?.passed ?? 0, total: value?.total ?? 0, passRate: value?.passRate ?? 0 }
    },
    async modelCompareRun(prompt, models, options) {
      const value = (await guard()('modelCompare.run', {
        prompt,
        models,
        ...(options?.repeats !== undefined ? { repeats: options.repeats } : {}),
        ...(options?.expect !== undefined ? { expect: options.expect } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.judge !== undefined ? { judge: options.judge } : {}),
      })) as { results?: ModelCompareRow[] } | undefined
      return Array.isArray(value?.results) ? value.results : []
    },
    async llmModels() {
      const value = (await guard()('llm.models', {})) as
        | { groups?: Array<{ id: string; name?: string; models?: Array<{ id: string; name?: string }> }> }
        | undefined
      const out: Array<{ provider: string; model: string; label?: string }> = []
      for (const group of value?.groups ?? []) {
        for (const model of group.models ?? []) {
          out.push({
            provider: group.id,
            model: model.id,
            label: model.name !== undefined && model.name !== model.id ? `${model.name}（${model.id}）` : model.id,
          })
        }
      }
      return out
    },
    // -------------------------------------------------------------- 会话 trace
    async sessionTrace(sessionId, limit = 500) {
      const value = (await guard()('session.trace', { sessionId, limit })) as
        | {
            sessionId?: string
            title?: string
            events?: Array<{ seq: number; time: number; type: string; data: unknown }>
            truncated?: boolean
          }
        | undefined
      return {
        sessionId: value?.sessionId ?? sessionId,
        title: value?.title ?? '',
        events: Array.isArray(value?.events) ? value.events : [],
        truncated: value?.truncated === true,
      }
    },
    // -------------------------------------------------------------- 记忆
    async memoryList(input) {
      const value = (await guard()('memory.list', input)) as { items?: MemoryEntry[]; total?: number } | undefined
      const items = value?.items
      return { items: Array.isArray(items) ? items : [], total: value?.total ?? 0 }
    },
    async memorySearch(input) {
      const value = (await guard()('memory.search', input)) as { items?: MemoryEntry[]; tokens?: number } | undefined
      const items = value?.items
      return { items: Array.isArray(items) ? items : [], tokens: value?.tokens ?? 0 }
    },
    async memoryRemember(input) {
      const value = (await guard()('memory.remember', input)) as { item?: MemoryEntry } | undefined
      if (value?.item === undefined) throw new Error('memory.remember 未返回记忆')
      return value.item
    },
    async memoryUpdate(id, patch) {
      const value = (await guard()('memory.update', { id, ...patch })) as { item?: MemoryEntry } | undefined
      if (value?.item === undefined) throw new Error('memory.update 未返回记忆')
      return value.item
    },
    async memoryForget(id) {
      const value = (await guard()('memory.forget', { id })) as { forgotten?: boolean } | undefined
      return value?.forgotten === true
    },
    async memoryPrompt(input) {
      const value = (await guard()('memory.prompt', input)) as { prompt?: string; tokens?: number } | undefined
      return { prompt: value?.prompt ?? '', tokens: value?.tokens ?? 0 }
    },
    async memoryResetStats() {
      const value = (await guard()('memory.resetStats', {})) as { reset?: number } | undefined
      return value?.reset ?? 0
    },
  }
}
