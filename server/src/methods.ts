/**
 * RPC 方法装配：把各服务包成框架的 UNARY_ROUTES。
 *
 * 分组：
 *   - settings / credentials / llm / skill  —— 前端直接消费的协议
 *   - host / workspace / session / agentPreset / goal / subagent
 *   - mcp / job / workflow —— Wexora 扩展域（框架没有对应 unary，见各服务注释）
 *   - subagent / memory / plan / task / goal 读面 —— 方法由
 *     `server/src/methods/<domain>.ts` 各自导出 `register<Domain>Methods(deps)`，
 *     本文件按「存在就调用」装载（见文件末尾的 DOMAIN_METHOD_MODULES）。
 *
 * 新域方法模块是并行委派产出的**新增文件**；未落盘时跳过，对应 RPC 保持
 * 下面的 stub（subagent）或退回 `unavailable`（其余），后端照常启动。
 */
import type { SettingsService } from './services/settings.js'
import type { CredentialsService } from './services/credentials.js'
import type { LlmService } from './services/llm.js'
import type { SessionService } from './services/sessions.js'
import { isGitRepo, log as gitLog, restore as gitRestore, checkpoint as gitCheckpoint, status as gitStatus, diff as gitDiff } from './services/git.js'
import { currentToolSession } from './services/toolPermissions.js'
import type { WorkspaceService } from './services/workspace.js'
import { resolveDefaultAgentPreset, type AgentPresetService } from './services/agent-presets.js'
import type { PresetGovernanceService } from './services/presetGovernance.js'
import { presetRuntimeIssues, resolvePresetRuntime } from './services/presetRuntime.js'
import type { GoalService } from './services/goals.js'
import type { SkillService } from './services/skills.js'
import { deleteSkill, importSkillDirectory, importSkillZip, readSkill, skillsDirectory, writeSkillMarkdown } from './services/skillDir.js'
import type { McpAuth, McpService } from './services/mcp.js'
import { createHash } from 'node:crypto'
import type { JobService } from './services/jobs.js'
import type { WorkflowService } from './services/workflows.js'
import { registerMethods } from './rpc/router.js'
import { RpcFailure } from './rpc/protocol.js'
import { questionService } from './services/questions.js'
import { auditLog } from './services/audit.js'
import { describeError, listErrorKinds } from './services/errorKinds.js'
import type { TaskCenter } from './services/taskCenter.js'
import type { PromptLibrary } from './services/promptLibrary.js'
import type { Updater } from './services/updater.js'
import type { ResourceRegistry, ResourceKind } from './services/resourceRegistry.js'
import { startupProfiler } from './services/startupProfile.js'
import { BackupService } from './services/backup.js'
import type { SchedulerService } from './services/scheduler.js'
import { AdvisorySyncService } from './services/advisorySync.js'
import { selectTenant, tenantInfo } from './services/tenant.js'
import type { TriggerService, TriggerType } from './services/triggers.js'
import { findWorkflowTemplate, listWorkflowTemplates } from './services/workflowTemplates.js'
import { findSkillMarketEntry } from './services/skillMarket.js'
import {
  clearMarketCache,
  getMcpMarketEntry,
  getSkillMarketEntry,
  listMarketSources,
  peekMcpMarket,
  peekSkillMarket,
  searchMcpMarket,
  searchSkillMarket,
} from './services/marketCatalog.js'
import { parseSkillMarkdown } from './services/skills.js'
import { unifiedDiff } from './utils/diff.js'
import { openPathWithSystem, revealPathWithSystem } from './utils/open-path.js'
import { chatProtocolMethods } from './methods/chatProtocol.js'
import { checkpointReviewMethods } from './methods/checkpointReview.js'
import { needsMeMethods } from './methods/needsMe.js'
import { listUsage, recordLlmCall, usageSummary } from './services/usage.js'
import { metricsSnapshot } from './services/metrics.js'
import { sessionProjections } from './services/sessionProjections.js'
import { listEvalCases, runEval, saveEvalCases } from './services/eval.js'
import { feedbackStats, listFeedback, recordFeedback } from './services/feedback.js'
import { runModelCompare, type CompareModelRef } from './services/modelCompare.js'
import { estimateCost } from './llm/pricing.js'
import { parseModelRoute } from './services/modelRouting.js'
import { exportCrashes, listCrashes } from './services/crash.js'
import { listTelemetry, recordTelemetry, setTelemetryEnabled, telemetryEnabled } from './services/telemetry.js'
import { chat } from './llm/executor.js'
import { normalizeBrowserUrl, openBrowser } from './services/browser.js'
import { fetchPage, inspectUrl } from './services/browserFetch.js'
import { runWithAccessModeSession, grantApproval } from './services/toolPermissions.js'
import { eventBus } from './services/events.js'
import { runWithToolRoot } from './tools/registry.js'
import {
  DEFAULT_SESSION_ACCESS_MODE,
  getSessionAccessMode,
  normalizeSessionAccessMode,
  setSessionAccessMode,
} from './services/toolPermissions.js'
import {
  clampAccessMode,
  getConfiguredTier,
  resolvePolicy,
  setConfiguredTier,
  type TrustTier,
} from './services/trustPolicy.js'
import semver from 'semver'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { HOST_VERSION } from './version.js'
export { HOST_VERSION }

let backupServiceInstance: BackupService | undefined

/** 延迟构造：避免模块加载时就创建 backups 目录（测试 / 精简装配用）。 */
function backupService(): BackupService {
  backupServiceInstance ??= new BackupService()
  return backupServiceInstance
}

/**
 * 评估 / 模型对比用的单次 LLM 调用。
 *
 * L-9 / X-4：此前只从 `completion_tokens` 取 token（且几乎总是 undefined，
 * 因为 OpenAI 系用 `output_tokens` 之外的命名），既没落账也没上限。
 * 现在：传输出上限、按「输入 + 输出」计 token、并记进全局用量报表。
 */
async function runModel(
  llm: LlmService,
  provider: string,
  model: string,
  prompt: string,
  purpose: 'eval' | 'compare' = 'compare',
  opts?: { signal?: AbortSignal },
): Promise<{ text: string; tokens?: number; usage?: Record<string, unknown>; cost?: number }> {
  const route = llm.resolveRoute(provider)
  const startedAt = Date.now()
  const reply = await chat({
    provider,
    model,
    messages: [{ role: 'user', content: prompt }],
    route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey },
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    ...(route.defaultMaxTokens === undefined ? {} : { maxOutputTokens: route.defaultMaxTokens }),
  })
  const usage = reply.usage as Record<string, unknown> | undefined
  const num = (...keys: string[]): number => {
    for (const key of keys) {
      const value = usage?.[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
    }
    return 0
  }
  const output = num('output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens')
  const input = num('input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens')
  const cacheRead = num('cache_read_input_tokens', 'cacheReadTokens', 'cached_tokens')
  const cacheWrite = num('cache_creation_input_tokens', 'cacheWriteTokens')
  const tokens = input + cacheRead + cacheWrite + output
  recordLlmCall({
    purpose,
    provider,
    model,
    usage,
    durationMs: Date.now() - startedAt,
    ok: true,
  })
  return {
    text: reply.text,
    ...(tokens === 0 ? {} : { tokens }),
    ...(usage === undefined ? {} : { usage }),
    ...(usage !== undefined ? { cost: estimateCost(provider, model, usage).total } : {}),
  }
}

/**
 * 新域服务（并行委派产出）。全部可选：未装载时对应 RPC 退回 `unavailable`。
 *
 * 类型故意用 `unknown`：接线层只负责「构造 + 注入」，方法签名由各自的
 * `methods/<domain>.ts` 消费（那里有真实类型）。这样服务类改名 / 改签名
 * 不会把接线层一起拖垮。
 */
export interface AgentDomainServices {
  plans?: unknown
  tasks?: unknown
  memory?: unknown
  /** 共享的 SubagentService（task 工具与 subagent RPC 用同一份）。 */
  subagents?: unknown
  /** 定时调度（P5-08）。 */
  scheduler?: unknown
  /** 事件触发（P5-09）。 */
  triggers?: unknown
  /** advisory 漏洞库自动同步（P5-9）。 */
  advisorySync?: unknown
  /** 工具注册中心（`tools` / `toolPermission` 两个 RPC 域的读 / 写面）。 */
  tools?: unknown
  /** bot 域（P0）：BotService（身份 / home / Home Chat）。 */
  bots?: unknown
  /** bot 工作项（P1）：BotItemService（状态机 / 事件流 / Needs you）。 */
  botItems?: unknown
  /** bot 自动化（P2）：BotAutomationService（定时 / 事件 / webhook）。 */
  automations?: unknown
  /** bot 连接器（P2）：BotConnectorService（入站 / 出站 / who-can-ask）。 */
  connectors?: unknown
  /** bot worker（P3）：BotWorkerService（worktree / 子会话 / 报告）。 */
  workers?: unknown
  /** bot 群聊（P3）：BotRoomService（房间 / 消息 / @提及）。 */
  rooms?: unknown
  /** bot 导入（P3）：BotImportService（只读 reader / plan / apply）。 */
  importer?: unknown
  /** 备份恢复后重建 bot 域内存索引。 */
  reloadBots?: () => Promise<void> | void
}

/**
 * 新域方法模块。
 *
 * 每个模块导出一个 `register<Domain>Methods(deps)`，deps 从 `domainDeps` 里
 * 按需取。`requires` 列出必须已装载的服务；缺任一个就跳过（不注册），
 * 避免注册出一堆调用即崩的处理器。
 */
const DOMAIN_METHOD_MODULES: ReadonlyArray<{
  key: string
  file: string
  exportName: string
  requires: readonly string[]
}> = [
  // subagent：模块内部自己 new SubagentService(sessions)，只需会话服务。
  { key: 'subagent', file: './methods/subagents.js', exportName: 'registerSubagentMethods', requires: [] },
  { key: 'memory', file: './methods/memory.js', exportName: 'registerMemoryMethods', requires: ['memory'] },
  // rules：WEXORA.md / AGENTS.md 链 + .wexora/rules/*.md 三种生效方式的规则编辑（依赖会话 cwd 解析）。
  { key: 'rules', file: './methods/rules.js', exportName: 'registerRulesMethods', requires: ['sessions'] },
  // hooks：PreToolUse / PostToolUse 生命周期钩子配置读写、单次测试运行与执行审计。
  { key: 'hooks', file: './methods/hooks.js', exportName: 'registerHooksMethods', requires: ['sessions', 'settings'] },
  // goal 读面 + plan / task / approval：一个模块注册三组。
  {
    key: 'agentExtras',
    file: './methods/agentExtras.js',
    exportName: 'registerAgentExtrasMethods',
    requires: ['goals', 'plans', 'tasks'],
  },
  // Plan 审批卡：Markdown 编辑回写提案 + 执行模式暂存 + 落盘 .wexora/plans。
  {
    key: 'planReview',
    file: './methods/planReview.js',
    exportName: 'registerPlanReviewMethods',
    requires: ['plans', 'sessions'],
  },
  // tool / toolPermission：工具清单、启用停用与权限档位（读面 + 写面）。
  { key: 'tools', file: './methods/tools.js', exportName: 'registerToolMethods', requires: ['tools'] },
  // MCP 与技能页的智能搜索：本地语义排序 + 可选模型增强。
  {
    key: 'mcpSkillsSearch',
    file: './methods/mcpSkillsSearch.js',
    exportName: 'registerMcpSkillsSearchMethods',
    requires: ['mcp', 'skills', 'llm'],
  },
  // bot 域（P0）：身份 / home 文件 / Home Chat / SOUL / MEMORY。
  { key: 'bots', file: './methods/bots.js', exportName: 'registerBotMethods', requires: ['bots'] },
  // bot 工作项（P1）：状态机 / 事件 / 评论 / 链接 / Needs you。
  { key: 'botItems', file: './methods/botItems.js', exportName: 'registerBotItemMethods', requires: ['botItems'] },
  // bot 自动化（P2）：定时 / 事件 / webhook。
  { key: 'automations', file: './methods/botAutomations.js', exportName: 'registerBotAutomationMethods', requires: ['automations'] },
  // bot 连接器（P2）：入站 / 出站 / who-can-ask。
  { key: 'connectors', file: './methods/botConnectors.js', exportName: 'registerBotConnectorMethods', requires: ['connectors'] },
  // bot worker（P3）：worktree / 子会话 / 报告。
  { key: 'workers', file: './methods/botWorkers.js', exportName: 'registerBotWorkerMethods', requires: ['workers'] },
  // bot 群聊（P3）：房间 / 消息 / @提及。
  { key: 'rooms', file: './methods/botRooms.js', exportName: 'registerBotRoomMethods', requires: ['rooms'] },
  // bot 导入（P3）：只读 reader / plan / apply。
  { key: 'importer', file: './methods/botImport.js', exportName: 'registerBotImportMethods', requires: ['importer'] },
]

/** 远程 A2A 任务的超时（C-1：与调用方 `AbortSignal.timeout` 默认值一致）。 */
const REMOTE_TASK_TIMEOUT_MS = 10 * 60_000

/**
 * C-1：等一个会话的 `turn/end`（事件驱动）。
 *
 * 旧实现是 500ms 忙轮询 `sessions.list()`：跨机任务跑满 10 分钟就是 1200 次
 * 全量会话列表扫描。这里订阅 mux 事件流，只认本 session 的 `turn/end`。
 * `stop()` 用于 `prompt` 同步抛错时收掉定时器与订阅，避免进程被 10 分钟的
 * 定时器吊住。
 */
function watchTurnEnd(
  sessionId: string,
  timeoutMs: number,
): { done: Promise<'completed' | 'timeout'>; stop: () => void } {
  let settled = false
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveDone: (status: 'completed' | 'timeout') => void = () => undefined
  const done = new Promise<'completed' | 'timeout'>((resolve) => {
    resolveDone = resolve
  })
  const finish = (status: 'completed' | 'timeout'): void => {
    if (settled) return
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    unsubscribe?.()
    resolveDone(status)
  }
  unsubscribe = eventBus.subscribe('mux', (frame) => {
    if (frame.method !== 'session/event') return
    const payload = frame.payload as { type?: string; sessionId?: string; event?: { type?: string } } | undefined
    if (payload?.type !== 'session/event' || payload.sessionId !== sessionId) return
    if (payload.event?.type === 'turn/end') finish('completed')
  })
  timer = setTimeout(() => finish('timeout'), timeoutMs)
  return { done, stop: () => finish('timeout') }
}

/** 一次 `agent.task` 的结果（幂等回放用）：成功带 value，失败带 RpcFailure 的 code/message。 */
type RemoteTaskOutcome =
  | { readonly kind: 'value'; readonly value: Record<string, unknown> }
  | { readonly kind: 'error'; readonly code: string; readonly message: string }

/**
 * C-1：幂等键存储。
 *
 * TTL 取 10 分钟——与远端任务超时同量级：调用方重试的窗口就是「超时后重发」，
 * 超过 10 分钟的键再回放也没有意义（远端任务本身也不跨进程重启续跑）。
 * 内存态，进程重启即失效。
 */
const REMOTE_TASK_REPLAY_TTL_MS = 600_000
/** 容量上限：超过就从最旧的键开始淘汰（Map 保插入序）。 */
const REMOTE_TASK_REPLAY_LIMIT = 200
const remoteTaskOutcomes = new Map<string, { readonly at: number; readonly outcome: Promise<RemoteTaskOutcome> }>()

function readRemoteTaskOutcome(requestId: string): Promise<RemoteTaskOutcome> | undefined {
  const entry = remoteTaskOutcomes.get(requestId)
  if (entry === undefined) return undefined
  if (Date.now() - entry.at >= REMOTE_TASK_REPLAY_TTL_MS) {
    remoteTaskOutcomes.delete(requestId)
    return undefined
  }
  return entry.outcome
}

function writeRemoteTaskOutcome(requestId: string, outcome: Promise<RemoteTaskOutcome>): void {
  remoteTaskOutcomes.set(requestId, { at: Date.now(), outcome })
  while (remoteTaskOutcomes.size > REMOTE_TASK_REPLAY_LIMIT) {
    const oldest = remoteTaskOutcomes.keys().next()
    if (oldest.done === true || oldest.value === undefined) break
    remoteTaskOutcomes.delete(oldest.value)
  }
}

/** 回放：成功原样返回（标 `replayed`），失败按原 code/message 抛回。 */
function settleRemoteTaskOutcome(outcome: RemoteTaskOutcome): Record<string, unknown> {
  if (outcome.kind === 'error') throw new RpcFailure(outcome.code, outcome.message)
  return { ...outcome.value, replayed: true }
}

/**
 * C-1：`agent.task` 的服务端实现。
 *
 * 一次性会话：建 → 跑 → 删（`finally`）。跨机任务不该在服务端留下会话，
 * 否则每次 A2A 调用都在远端堆一个永不回收的会话。
 */
async function runRemoteAgentTask(payload: any, sessions: SessionService): Promise<unknown> {
  const prompt = String(payload?.prompt ?? '').trim()
  if (prompt.length === 0) {
    throw new RpcFailure('bad-request', 'prompt is required', { issues: ['prompt is required'] })
  }
  const context = typeof payload?.context === 'string' ? payload.context : ''
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : ''
  const declaredTools = Array.isArray(payload?.tools)
    ? payload.tools.filter((item: unknown): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined
  const budgetTokens = typeof payload?.budget?.budgetTokens === 'number' ? payload.budget.budgetTokens : undefined
  const budgetCost = typeof payload?.budget?.budgetCost === 'number' ? payload.budget.budgetCost : undefined

  const execute = async (): Promise<Record<string, unknown>> => {
    const created = sessions.create({ title: `远程任务：${prompt.slice(0, 40)}` })
    const sessionId = created.sessionId
    try {
      const selection = sessions.currentSelection(sessionId)
      if (selection === undefined) {
        throw new RpcFailure('no-model', '服务端没有选中模型，无法执行远程任务', { issues: ['no model'] })
      }
      // tools → 子会话工具白名单。sessions 侧的白名单只决定「模型能看见哪些
      // 工具」；执行期仍由 toolPermissions 的 checkExecutionGate 兜底。
      if (declaredTools !== undefined) sessions.setSubagentCaps(sessionId, { tools: declaredTools })
      if (budgetTokens !== undefined || budgetCost !== undefined) {
        sessions.setBudget(sessionId, budgetTokens, budgetCost)
      }
      // 先订阅再 prompt：否则「回合已结束才订阅」会永久等到超时。
      const watcher = watchTurnEnd(sessionId, REMOTE_TASK_TIMEOUT_MS)
      try {
        await sessions.prompt(sessionId, {
          content: [{ type: 'text', text: context.length === 0 ? prompt : `${context}\n\n---\n\n${prompt}` }],
        })
      } catch (error) {
        watcher.stop()
        throw error
      }
      const status = await watcher.done
      return { sessionId, status, text: sessions.finalText(sessionId) ?? '' }
    } finally {
      sessions.remove(sessionId)
    }
  }

  if (requestId.length === 0) return execute()
  const replay = readRemoteTaskOutcome(requestId)
  if (replay !== undefined) return settleRemoteTaskOutcome(await replay)
  let settle: (outcome: RemoteTaskOutcome) => void = () => undefined
  const outcome = new Promise<RemoteTaskOutcome>((resolve) => {
    settle = resolve
  })
  writeRemoteTaskOutcome(requestId, outcome)
  try {
    const value = await execute()
    settle({ kind: 'value', value })
    return value
  } catch (error) {
    const failure: RemoteTaskOutcome =
      error instanceof RpcFailure
        ? { kind: 'error', code: error.code, message: error.message }
        : {
            kind: 'error',
            code: 'internal',
            message: error instanceof Error ? error.message : String(error),
          }
    settle(failure)
    throw error
  }
}

export async function registerAllMethods(deps: {
  settings: SettingsService
  credentials: CredentialsService
  llm: LlmService
  sessions: SessionService
  workspace: WorkspaceService
  agentPresets: AgentPresetService
  /** P2-1：预设 eval / 灰度 / 遥测治理。 */
  presetGovernance?: PresetGovernanceService
  goals: GoalService
  skills: SkillService
  mcp: McpService
  jobs: JobService
  workflows: WorkflowService
  taskCenter: TaskCenter
  promptLibrary: PromptLibrary
  updater: Updater
  resources: ResourceRegistry
} & AgentDomainServices): Promise<void> {
  const {
    settings,
    credentials,
    llm,
    sessions,
    workspace,
    agentPresets,
    presetGovernance,
    goals,
    skills,
    mcp,
    jobs,
    workflows,
    taskCenter,
    promptLibrary,
    updater,
    resources,
    plans,
    tasks,
    memory,
    scheduler,
    triggers,
    advisorySync: advisorySyncDep,
  } = deps
  const advisorySync = advisorySyncDep as AdvisorySyncService | undefined

  /** git 读面用的会话 id：优先 payload.sessionId，否则用当前工具会话。 */
  function gitSessionId(payload: unknown): string {
    const value = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>).sessionId : undefined
    if (typeof value === 'string' && value.length > 0) return value
    return currentToolSession() ?? ''
  }

  registerMethods({
    // P1：宿主斜杠命令（/compact /fork /plan /permission /help）与 @ 文件/会话引用候选。
    ...chatProtocolMethods({ sessions, ...(settings === undefined ? {} : { settings }) }),
    ...checkpointReviewMethods({ sessions }),
    // B3：Needs Me 收件箱聚合 + 非阻塞提问跳过/转后台。
    ...needsMeMethods({ sessions, plans: plans as never }),
    // ---------------------------------------------------------- host
    'host.describe': async () => ({
      version: HOST_VERSION,
      cwd: process.cwd(),
      attachedSessions: 0,
      home: os.homedir(),
      canOpenPath: true,
      trustTier: getConfiguredTier(),
    }),
    // P3-6：启动性能归因（分段耗时 + 慢段）。
    'host.startupProfile': async () => startupProfiler.snapshot(),
    'host.pickDirectory': async () => ({ path: null }),
    'host.listDirectory': async (payload) => listDirectory(payload?.path),
    'host.createDirectory': async (payload) => createDirectory(payload?.path, payload?.name),
    'host.openPath': async (payload) => {
      const target = typeof payload === 'string' ? payload : payload?.path
      try {
        openPathWithSystem(String(target ?? ''))
        return { opened: true }
      } catch (error) {
        throw new RpcFailure('bad-request', error instanceof Error ? error.message : String(error))
      }
    },
    'host.revealPath': async (payload) => {
      const target = typeof payload === 'string' ? payload : payload?.path
      try {
        revealPathWithSystem(String(target ?? ''))
        return { revealed: true }
      } catch (error) {
        throw new RpcFailure('bad-request', error instanceof Error ? error.message : String(error))
      }
    },

    // ---------------------------------------------------------- audit
    // 安全相关动作的追加式审计（审批 / 权限 / 凭据 / 插件 / MCP）。
    // 只读；导出走 JSONL 原文，方便接 SIEM 或人工 grep。
    'audit.list': async (payload) => {
      const limit = typeof payload?.limit === 'number' ? Math.max(1, Math.min(2000, payload.limit)) : 200
      const type = typeof payload?.type === 'string' ? payload.type : undefined
      const runId = typeof payload?.runId === 'string' && payload.runId.length > 0 ? payload.runId : undefined
      return { entries: auditLog.list(limit, type, runId) }
    },
    'audit.export': async () => auditLog.exportWithChain(),
    // P0-6：哈希链校验。返回 ok / checked / brokenAt / reason。
    'audit.verify': async () => auditLog.verify(),
    // 错误显示单一真源（P2-8）：code → { title, owner, action }。
    'error.describe': async (payload) => describeError(String(payload?.code ?? ''), payload?.message === undefined ? undefined : String(payload.message)),
    'error.list': async () => ({ kinds: listErrorKinds() }),
    'audit.summary': async () => auditLog.summary(),

    // ---------------------------------------------------------- 可观测性 / 评估
    'usage.list': async (payload) => listUsage({
      ...(typeof payload?.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
      ...(typeof payload?.purpose === 'string' ? { purpose: payload.purpose as NonNullable<Parameters<typeof listUsage>[0]>['purpose'] } : {}),
      ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
    }),
    // L-9：支持按会话 / bot / 用途 / 模型 / 时间窗切片。
    // 此前只返回全局汇总 —— 想知道「标题生成这个月花了多少」做不到。
    'usage.summary': async (payload) => usageSummary({
      ...(typeof payload?.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
      ...(typeof payload?.botId === 'string' ? { botId: payload.botId } : {}),
      ...(typeof payload?.purpose === 'string' ? { purpose: payload.purpose as NonNullable<Parameters<typeof usageSummary>[0]>['purpose'] } : {}),
      ...(typeof payload?.model === 'string' ? { model: payload.model } : {}),
      ...(typeof payload?.since === 'number' ? { since: payload.since } : {}),
      ...(typeof payload?.until === 'number' ? { until: payload.until } : {}),
    }),
    'metrics.snapshot': async () => metricsSnapshot(),
    'eval.list': async () => listEvalCases(),
    'eval.save': async (payload) => saveEvalCases(Array.isArray(payload?.cases) ? payload.cases : []),
    'eval.run': async (payload) => {
      const fallback = llm.defaultSelection()
      const provider = typeof payload?.provider === 'string' ? payload.provider : fallback?.provider
      const model = typeof payload?.model === 'string' ? payload.model : fallback?.model
      if (provider === undefined || model === undefined) {
        throw new RpcFailure('bad-request', '评估需要指定模型，且当前没有已登记的供应商', {})
      }
      return runEval((prompt) => runModel(llm, provider, model, prompt), {
        ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
      })
    },
    'feedback.list': async (payload) => listFeedback(typeof payload?.limit === 'number' ? payload.limit : 200),
    'feedback.record': async (payload) => recordFeedback({
      sessionId: String(payload?.sessionId ?? ''),
      value: payload?.value === 'up' ? 'up' : 'down',
      ...(typeof payload?.comment === 'string' ? { comment: payload.comment } : {}),
    }),
    'feedback.stats': async () => feedbackStats(),
    'modelCompare.run': async (payload) => {
      const prompt = String(payload?.prompt ?? '')
      const models = Array.isArray(payload?.models) ? payload.models : []
      const rawJudge = payload?.judge as Record<string, unknown> | undefined
      let judge: { mode: 'expect' | 'llm'; rubric?: string; judgeModel?: CompareModelRef } | undefined
      if (rawJudge !== null && typeof rawJudge === 'object' && (rawJudge.mode === 'llm' || rawJudge.mode === 'expect')) {
        const routeJudge = parseModelRoute(rawJudge.judgeModel)
          ?? parseModelRoute(settings.value<{ title?: unknown }>('agent-model-routing').title)
        judge = {
          mode: rawJudge.mode,
          ...(typeof rawJudge.rubric === 'string' ? { rubric: rawJudge.rubric } : {}),
          ...(routeJudge !== undefined ? { judgeModel: { provider: routeJudge.provider, model: routeJudge.model } } : {}),
        }
      }
      return runModelCompare({
        prompt,
        models: models
          .filter((item: unknown) => item !== null && typeof item === 'object')
          .map((item: unknown) => {
            const record = item as Record<string, unknown>
            return { provider: String(record.provider ?? ''), model: String(record.model ?? '') }
          }),
        ...(typeof payload?.expect === 'string' ? { expect: payload.expect } : {}),
        ...(typeof payload?.repeats === 'number' ? { repeats: payload.repeats } : {}),
        ...(typeof payload?.timeoutMs === 'number' ? { timeoutMs: payload.timeoutMs } : {}),
        ...(judge !== undefined ? { judge } : {}),
        runner: (provider, model, text, opts) => runModel(llm, provider, model, text, 'compare', opts),
      })
    },
    'crash.list': async (payload) => listCrashes(typeof payload?.limit === 'number' ? payload.limit : 100),
    'crash.export': async () => ({ text: exportCrashes() }),
    'telemetry.get': async () => ({ enabled: telemetryEnabled() }),
    'telemetry.set': async (payload) => setTelemetryEnabled(payload?.enabled === true),
    'telemetry.list': async (payload) => listTelemetry(typeof payload?.limit === 'number' ? payload.limit : 200),
    'telemetry.record': async (payload) => {
      recordTelemetry(String(payload?.type ?? ''), payload?.props !== null && typeof payload?.props === 'object' ? payload.props as Record<string, unknown> : undefined)
      return { recorded: true }
    },
    'host.updateInfo': async () => {
      const status = updater.status()
      return {
        version: HOST_VERSION,
        channel: status.channel,
        updateAvailable: status.available ?? null,
        staged: status.staged ?? null,
        restartRequired: status.restartRequired === true,
        forced: updater.isForced(),
        error: status.error ?? null,
      }
    },
    // P3-1：自动更新（检查 / 下载校验 / 暂存 / 回滚）。
    'update.check': async () => updater.check(),
    'update.download': async () => {
      const downloaded = await updater.download()
      return { ...downloaded, staged: updater.stage(downloaded) }
    },
    'update.stage': async () => updater.status(),
    // 服务端只负责 sidecar 包的下载/校验/暂存；桌面安装包替换由壳侧 electron-updater 执行，
    // 这里不伪造「已安装成功」。
    'update.apply': async () => ({
      applied: false,
      restartRequired: updater.status().restartRequired === true,
      requiresShellInstall: true,
    }),
    'update.rollback': async () => updater.rollback(),
    'update.status': async () => updater.status(),
    // P3-2：资源回执台账（技能 / MCP / 插件 / 模板 / 工具）。
    'resource.list': async (payload) => resources.list(
      typeof payload?.kind === 'string' ? (payload.kind as ResourceKind) : undefined,
    ),
    'resource.get': async (payload) => ({ receipt: resources.get(String(payload?.id ?? '')) }),
    'resource.record': async (payload) => {
      const minClientVersion = typeof payload?.minClientVersion === 'string' ? payload.minClientVersion.trim() : ''
      if (minClientVersion.length > 0) {
        const current = HOST_VERSION
        const incompatible =
          semver.valid(minClientVersion) === null ||
          (semver.valid(current) !== null && semver.lt(current, minClientVersion))
        if (incompatible) {
          auditLog.record({
            type: 'resource.incompatible',
            actor: 'user',
            target: String(payload?.id ?? ''),
            outcome: 'blocked',
            data: { minClientVersion, currentVersion: current, kind: payload?.kind ?? 'plugin' },
          })
          throw new RpcFailure('resource-incompatible', '需要客户端 >= ' + minClientVersion + '，当前版本 ' + current, {
            minClientVersion,
            currentVersion: current,
          })
        }
      }
      return resources.record({
        id: String(payload?.id ?? ''),
        kind: (typeof payload?.kind === 'string' ? payload.kind : 'plugin') as ResourceKind,
        version: String(payload?.version ?? ''),
        contentHash: String(payload?.contentHash ?? ''),
        source: String(payload?.source ?? ''),
        ...(typeof payload?.backupPath === 'string' ? { backupPath: payload.backupPath } : {}),
        ...(typeof payload?.minClientVersion === 'string' ? { minClientVersion: payload.minClientVersion } : {}),
      })
    },
    'resource.rollback': async (payload) => resources.rollback(String(payload?.id ?? '')),
    'resource.remove': async (payload) => ({ removed: resources.remove(String(payload?.id ?? '')) }),
    'resource.prune': async (payload) => resources.prune(typeof payload?.keep === 'number' ? payload.keep : 200),

    // ---------------------------------------------------------- backup
    // 备份 / 恢复数据目录（配置、凭据、会话、技能、MCP、工作流、记忆…）。
    // 恢复前会自动打一份「恢复前」快照；插件目录默认不备份。
    'backup.create': async (payload) => backupService().create({
      ...(typeof payload?.label === 'string' ? { label: payload.label } : {}),
      ...(payload?.includePlugins === true ? { includePlugins: true } : {}),
      ...(payload?.includeCredentials === false ? { includeCredentials: false } : {}),
    }),
    'backup.list': async () => backupService().list(),
    'backup.restore': async (payload) => {
      const id = String(payload?.id ?? '')
      if (id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      const result = backupService().restore(id.trim(), {
        ...(payload?.includePlugins === true ? { includePlugins: true } : {}),
        ...(payload?.includeCredentials === false ? { includeCredentials: false } : {}),
      })
      // 恢复后重建 bot 域内存索引（bots / items / automations / connectors / rooms / workers）。
      try {
        await deps.reloadBots?.()
      } catch (error) {
        console.warn('[wexora-server] 恢复后重建 bot 索引失败：', error)
      }
      return result
    },
    'backup.remove': async (payload) => {
      const id = String(payload?.id ?? '')
      if (id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      return backupService().remove(id.trim())
    },

    // ---------------------------------------------------------- settings
    'settings.describe': async () => settings.describe(),
    'settings.openDocument': async () => ({ opened: true }),
    'settings.update': async (payload) => settings.update(String(payload?.ns ?? ''), payload?.patch ?? {}, payload?.expectedRevision),
    'settings.replace': async (payload) => settings.replace(String(payload?.ns ?? ''), payload?.section ?? {}, payload?.expectedRevision),
    'settings.mutate': async (payload) => {
      const ns = String(payload?.ns ?? '')
      const ops = Array.isArray(payload?.ops) ? payload.ops : []
      return settings.mutate(ns, ops, payload?.expectedRevision)
    },

    // ---------------------------------------------------------- credentials
    'credentials.describe': async (payload) => {
      const refs = Array.isArray(payload?.refs) ? payload.refs.map((r: unknown) => String(r)) : []
      return { credentials: credentials.describe(refs) }
    },
    'credentials.set': async (payload) => {
      credentials.set(String(payload?.ref ?? ''), String(payload?.value ?? ''))
      return {}
    },
    'credentials.unset': async (payload) => {
      credentials.unset(String(payload?.ref ?? ''))
      return {}
    },
    // 轮换主密钥并重新加密已落盘的凭据（env 来源不落盘）。
    'credentials.rotateKey': async () => credentials.rotateKey(),

    // ---------------------------------------------------------- llm
    'llm.providers': async () => ({ providers: llm.providers() }),
    'llm.models': async () => llm.models(),
    'llm.health': async () => llm.health(),
    'llm.catalog.import': async (payload) => llm.importCatalogFromUrl(String(payload?.url ?? '')),
    'llm.discoverModels': async (payload, signal) => {
      const request = {
        settingsNs: String(payload?.settingsNs ?? ''),
        ...(payload?.provider === undefined ? {} : { provider: String(payload.provider) }),
        ...(payload?.baseURL === undefined ? {} : { baseURL: String(payload.baseURL) }),
        ...(payload?.api === undefined ? {} : { api: String(payload.api) }),
        ...(payload?.apiKey === undefined ? {} : { apiKey: String(payload.apiKey) }),
      }
      if (request.settingsNs.length === 0) {
        throw new RpcFailure('bad-request', 'settingsNs is required', { issues: ['settingsNs is required'] })
      }
      return llm.discoverModels(request, signal)
    },

    // ---------------------------------------------------------- workspace
    'workspace.list': async () => workspace.list(),
    'workspace.create': async (payload) => workspace.create(String(payload?.path ?? '')),
    'workspace.rename': async (payload) => workspace.rename(String(payload?.workspaceId ?? ''), String(payload?.title ?? '')),
    'workspace.delete': async (payload) => workspace.remove(String(payload?.workspaceId ?? '')),
    'workspace.insertBefore': async (payload) => workspace.moveWorkspace(
      String(payload?.workspaceId ?? ''),
      payload?.beforeWorkspaceId === undefined ? undefined : String(payload.beforeWorkspaceId),
    ),
    'workspace.insertSessionBefore': async (payload) => workspace.moveSession(
      String(payload?.workspaceId ?? ''),
      String(payload?.sessionId ?? ''),
      payload?.beforeSessionId === undefined ? undefined : String(payload.beforeSessionId),
    ),
    'workspace.archiveSession': async (payload) => workspace.archiveSession(String(payload?.sessionId ?? '')),

    // ---------------------------------------------------------- workspaceFiles（预览器）
    // 会话工作区内的文件读取：相对路径按会话 cwd 解析，绝对路径原样使用。
    'workspaceFiles.stat': async (payload) => workspaceFileStat(fileCwd(sessions, payload?.sessionId), payload?.path),
    // P2-2：代码块「保存为文件」——仅允许工作区根目录内、非只读档位、≤512KB 文本。
    'workspaceFiles.write': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const cwd = fileCwd(sessions, sessionId)
      if (getSessionAccessMode(sessionId) === 'read-only') {
        throw new RpcFailure('forbidden', '当前会话为只读权限档位，不能写入文件')
      }
      const root = path.resolve(cwd.length > 0 ? cwd : process.cwd())
      const { absolute } = resolveSessionFile(root, payload?.path)
      if (absolute !== root && !absolute.startsWith(root + path.sep)) {
        throw new RpcFailure('bad-request', '只能写入当前会话工作区内的路径')
      }
      const content = String(payload?.content ?? '')
      if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
        throw new RpcFailure('bad-request', '代码内容超过 512KB 上限')
      }
      fs.mkdirSync(path.dirname(absolute), { recursive: true })
      fs.writeFileSync(absolute, content, 'utf8')
      return { path: absolute, bytes: Buffer.byteLength(content, 'utf8') }
    },
    'workspaceFiles.list': async (payload) => workspaceFileList(fileCwd(sessions, payload?.sessionId), payload?.path),
    'workspaceFiles.tree': async (payload) => workspaceFileTree(fileCwd(sessions, payload?.sessionId), payload?.path),
    'workspaceFiles.diff': async (payload) => {
      const cwd = fileCwd(sessions, payload?.sessionId)
      const left = resolveSessionFile(cwd, payload?.path).absolute
      const right = resolveSessionFile(cwd, payload?.otherPath).absolute
      let before = ''
      let after = ''
      try {
        if (fs.existsSync(left)) before = fs.readFileSync(left, 'utf8')
        if (fs.existsSync(right)) after = fs.readFileSync(right, 'utf8')
      } catch {
        return { supported: false, reason: 'file read failed' }
      }
      return { supported: true, path: left, otherPath: right, ...unifiedDiff(before, after) }
    },
    'workspaceFiles.read': async (payload) => workspaceFileRead(
      fileCwd(sessions, payload?.sessionId),
      payload?.path,
      payload?.offset === undefined ? undefined : Number(payload.offset),
      payload?.limit === undefined ? undefined : Number(payload.limit),
    ),
    'workspaceFiles.readBytes': async (payload) => workspaceFileReadBytes(fileCwd(sessions, payload?.sessionId), payload?.path),

    // ---------------------------------------------------------- terminal / browser（右侧面板）
    // 终端：复用工具注册中心的 `run_command`（超时 / 输出上限 / 进程树终止
    // 都在那条路径里），面板只负责发命令与显示输出。
    'terminal.run': async (payload) => {
      const registry = deps.tools as { run?: (name: string, args: Record<string, unknown>) => Promise<unknown> } | undefined
      if (registry === undefined || typeof registry.run !== 'function') {
        throw new RpcFailure('unavailable', '工具注册中心未就绪', { issues: ['tools registry unavailable'] })
      }
      const command = typeof payload?.command === 'string' ? payload.command.trim() : ''
      if (command.length === 0) {
        throw new RpcFailure('bad-request', 'command is required', { issues: ['command is required'] })
      }
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      const cwd = fileCwd(sessions, sessionId)
      // 与 agent 执行工具同一条上下文链：会话访问模式（完全权限 / 仅可查看 /
      // 计划模式）+ 会话工作区根，否则终端里的命令会被无会话闸门拦成「需要审批」。
      const run = (): Promise<unknown> =>
        registry.run!('run_command', {
          command,
          ...(cwd.length > 0 ? { cwd } : {}),
          ...(payload?.timeout_ms === undefined ? {} : { timeout_ms: Number(payload.timeout_ms) }),
        })
      const result = (await (sessionId.length > 0
        ? runWithAccessModeSession(sessionId, () => runWithToolRoot(cwd.length > 0 ? cwd : undefined, run))
        : run())) as {
        isError?: boolean
        output?: unknown
        content?: string
        error?: { code?: string; message?: string }
      }
      if (result?.isError === true) {
        // 审批缺失是「可以解决」的状态：回一个结构化标记，前端据此给出
        // 「授权后运行」按钮，而不是把后端文案当普通错误显示。
        if (result.error?.code === 'TOOL_APPROVAL_REQUIRED') {
          return {
            ok: false,
            approvalRequired: true,
            message: result.error.message ?? '该命令需要人工审批',
          }
        }
        throw new RpcFailure(result.error?.code ?? 'terminal-failed', result.error?.message ?? '命令执行失败', {
          issues: [result.error?.message ?? '命令执行失败'],
        })
      }
      return { ok: true, output: result?.output ?? null, content: result?.content ?? '' }
    },
    // 终端授权：把 run_command 授权给本会话（与 agent 的审批同一份授权表）。
    'terminal.approve': async (payload) => {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      grantApproval('run_command', sessionId.length > 0 ? sessionId : undefined)
      return { ok: true }
    },
    'browser.open': async (payload) => {
      const url = typeof payload?.url === 'string' ? payload.url.trim() : ''
      // 先归一化：显式 http 保持 http，裸域名补协议（本机补 http）。
      const target = normalizeBrowserUrl(url)
      if (target.length === 0) {
        throw new RpcFailure('bad-request', 'url must start with http:// or https://', {
          issues: ['url must start with http:// or https://'],
        })
      }
      const result = openBrowser(target)
      if (!result.ok) {
        throw new RpcFailure('browser-open-failed', result.error ?? '打开浏览器失败', {
          issues: [result.error ?? '打开浏览器失败'],
        })
      }
      return { ok: true, url: result.url ?? target }
    },
    /**
     * 探测一个 URL（内置浏览器用）：跟随重定向，返回最终地址、状态码，
     * 以及是否被 `X-Frame-Options` / `CSP frame-ancestors` 禁止内嵌。
     * 不下载正文，失败时返回结构化 error 而不是抛异常。
     */
    'browser.inspect': async (payload) => {
      const url = typeof payload?.url === 'string' ? payload.url.trim() : ''
      if (!/^https?:\/\//i.test(url)) {
        throw new RpcFailure('bad-request', 'url must start with http:// or https://', {
          issues: ['url must start with http:// or https://'],
        })
      }
      return await inspectUrl(url)
    },
    /**
     * 本地代理兜底：取回页面正文，前端用 `srcDoc` 渲染以绕开 frame-ancestors。
     * 只允许 http(s)，限制 2MB / 8s；非文本内容返回空 html。
     */
    'browser.fetch': async (payload) => {
      const url = typeof payload?.url === 'string' ? payload.url.trim() : ''
      if (!/^https?:\/\//i.test(url)) {
        throw new RpcFailure('bad-request', 'url must start with http:// or https://', {
          issues: ['url must start with http:// or https://'],
        })
      }
      const maxBytes = typeof payload?.maxBytes === 'number' ? payload.maxBytes : undefined
      return await fetchPage(url, maxBytes !== undefined ? { maxBytes } : {})
    },

    // ---------------------------------------------------------- session
    'session.list': async (payload) => sessions.list(payload),
    'session.search': async (payload) =>
      sessions.search(String(payload?.query ?? ''), {
        ...(payload?.scope === 'title' || payload?.scope === 'fulltext' ? { scope: payload.scope } : {}),
        ...(typeof payload?.cursor === 'string' ? { cursor: payload.cursor } : {}),
        ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
        ...(typeof payload?.workspaceId === 'string' ? { workspaceId: payload.workspaceId } : {}),
      }),
    // G-7：跨会话全文索引重建（异常退出 / 检查点回滚后手动触发）。
    'session.index.rebuild': async (payload) =>
      sessions.rebuildSearchIndex(typeof payload?.sessionId === 'string' && payload.sessionId.length > 0 ? payload.sessionId : undefined),
    // G-6：统一投影注册表快照 + 逐 key opt-out。
    'session.projections': async (payload) => ({
      keys: sessionProjections.visibleKeysForSession(String(payload?.sessionId ?? '')),
      values: sessionProjections.snapshotFor(
        String(payload?.sessionId ?? ''),
        Array.isArray(payload?.keys) ? payload.keys.map(String) : undefined,
      ),
    }),
    'session.projections.subscribe': async (payload) => {
      sessionProjections.setSubscribedKeys(
        payload?.keys === null || payload?.keys === undefined
          ? null
          : Array.isArray(payload.keys)
            ? payload.keys.map(String)
            : [],
      )
      return { keys: sessionProjections.getSubscribedKeys() }
    },
    'session.create': async (payload) => {
      const input = (payload ?? {}) as Record<string, unknown>
      // 首次引导里选的默认工作区 / 角色：只在调用方没显式指定时生效。
      const onboarding = settings.value<{
        defaultWorkspaceId?: string
        defaultAgentPreset?: string
      }>('wexora-onboarding')
      const workspaceId =
        typeof input.workspaceId === 'string' && input.workspaceId.length > 0
          ? input.workspaceId
          : onboarding.defaultWorkspaceId
      // 与 agentPreset.list 共用同一解析器：新键 → 旧键 → 静态 isDefault。
      const requestedPreset =
        typeof input.agentPreset === 'string' && input.agentPreset.length > 0
          ? input.agentPreset
          : resolveDefaultAgentPreset(settings, agentPresets.list().presets)
      // P2-1：只有调用方没显式指定预设时才走灰度；显式选择永远尊重用户。
      const agentPreset =
        typeof input.agentPreset === 'string' && input.agentPreset.length > 0
          ? requestedPreset
          : (requestedPreset === undefined || presetGovernance === undefined
              ? requestedPreset
              : presetGovernance.pickCanaryPreset(requestedPreset))
      const createPayload: {
        workspaceId?: string
        cwd?: string
        sessionId?: string
        agentPreset?: string
        title?: string
        botId?: string
        botChatKind?: 'home' | 'chat' | 'thread' | 'automation' | 'worker' | 'room'
        botItemId?: string
      } = {}
      if (typeof input.cwd === 'string') createPayload.cwd = input.cwd
      if (typeof input.sessionId === 'string') createPayload.sessionId = input.sessionId
      if (typeof input.title === 'string') createPayload.title = input.title
      if (typeof input.botId === 'string') createPayload.botId = input.botId
      if (
        input.botChatKind === 'home' || input.botChatKind === 'chat' || input.botChatKind === 'thread' ||
        input.botChatKind === 'automation' || input.botChatKind === 'worker' || input.botChatKind === 'room'
      ) {
        createPayload.botChatKind = input.botChatKind
      }
      if (typeof input.botItemId === 'string') createPayload.botItemId = input.botItemId
      if (typeof workspaceId === 'string' && workspaceId.length > 0) {
        createPayload.workspaceId = workspaceId
      }
      if (typeof agentPreset === 'string' && agentPreset.length > 0) {
        createPayload.agentPreset = agentPreset
      }
      return sessions.create(createPayload)
    },
    'session.history': async (payload) => sessions.history(String(payload?.sessionId ?? ''), {
      ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
      ...(typeof payload?.sinceSeq === 'number' ? { sinceSeq: payload.sinceSeq } : {}),
      // 官方客户端 doOpen / loadOlder 传的是 maxMessages / beforeSeq（分页契约）。
      ...(typeof payload?.maxMessages === 'number' ? { maxMessages: payload.maxMessages } : {}),
      ...(typeof payload?.beforeSeq === 'number' ? { beforeSeq: payload.beforeSeq } : {}),
      ...(Array.isArray(payload?.projectionKeys) ? { projectionKeys: payload.projectionKeys.map(String) } : {}),
    }),
    // 官方赞踩 Remote（ctx.remote.messageFeedback → POST /api/messageFeedback/list 等）。
    // dsh-api-gateway 的 invoke() 发的是 `{ args: { request: {...} } }`（args 是按 wire 名
    // 组织的对象），不是数组；同时兼容位置数组与直接 request 便于脚本/测试调用。
    'messageFeedback/list': async (payload) => {
      const request = feedbackRemoteRequest(payload)
      return sessions.messageFeedbackList(String(request.sessionId ?? ''))
    },
    'messageFeedback/put': async (payload) => {
      const request = feedbackRemoteRequest(payload)
      const rating = request.rating === 'negative' ? 'negative' : 'positive'
      return sessions.messageFeedbackPut({
        sessionId: String(request.sessionId ?? ''),
        messageId: String(request.messageId ?? ''),
        rating,
        ...(typeof request.note === 'string' ? { note: request.note } : {}),
        ifVersion: typeof request.ifVersion === 'string' ? request.ifVersion : null,
      })
    },
    'messageFeedback/delete': async (payload) => {
      const request = feedbackRemoteRequest(payload)
      return sessions.messageFeedbackDelete({
        sessionId: String(request.sessionId ?? ''),
        messageId: String(request.messageId ?? ''),
        ifVersion: String(request.ifVersion ?? ''),
      })
    },
    'session.models': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      // E-4 / 契约对齐：官方 sessionModelsValueSchema 要求 current 为非空 {provider, model}（不接受 null），
      // 不存在的会话返回 session-not-found 业务错误（sessions.meta 内部抛 RpcFailure('session-not-found')）。
      sessions.meta(sessionId)
      const catalog = llm.models()
      let current = sessions.currentSelection(sessionId)
      if (current === undefined) {
        for (const group of catalog.groups) {
          const first = group.models[0] as { id?: string } | undefined
          if (first?.id !== undefined && first.id.length > 0) {
            current = { provider: group.id, model: first.id }
            break
          }
        }
      }
      if (current === undefined) {
        throw new RpcFailure('no-model', '没有已登记的可用模型，无法返回模型选择', { sessionId })
      }
      const routable = catalog.groups.some((group) => group.id === current.provider)
      return { current, routable, groups: catalog.groups, failures: catalog.failures }
    },
    'session.selectModel': async (payload) => sessions.selectModel(
      String(payload?.sessionId ?? ''),
      String(payload?.provider ?? ''),
      String(payload?.model ?? ''),
      payload?.reasoningEffort === undefined ? undefined : String(payload.reasoningEffort),
    ),
    'session.rename': async (payload) => sessions.rename(String(payload?.sessionId ?? ''), String(payload?.title ?? '')),
    'session.meta': async (payload) => sessions.meta(String(payload?.sessionId ?? '')),
    'session.pin': async (payload) => sessions.pin(String(payload?.sessionId ?? ''), payload?.pinned === true),
    'session.star': async (payload) => sessions.star(String(payload?.sessionId ?? ''), payload?.starred === true),
    'session.tag': async (payload) =>
      sessions.tag(
        String(payload?.sessionId ?? ''),
        Array.isArray(payload?.tags) ? payload.tags.map((tag: unknown) => String(tag)) : [],
      ),
    // P1-2：会话树。`session.children` 只列直接子会话，`session.tree` 递归。
    'session.children': async (payload) => ({ children: sessions.children(String(payload?.sessionId ?? '')) }),
    'session.tree': async (payload) => ({
      tree: sessions.tree(
        typeof payload?.sessionId === 'string' && payload.sessionId.length > 0 ? payload.sessionId : undefined,
      ),
    }),
    'session.export': async (payload) => {
      if (payload?.format === 'zip' || payload?.includeDescendants === true) {
        const bundle = sessions.exportBundle(String(payload?.sessionId ?? ''), {
          includeDescendants: payload?.includeDescendants === true,
          format: payload?.format === 'md' ? 'md' : 'zip',
        })
        return { filename: bundle.filename, contentType: bundle.contentType, base64: bundle.body.toString('base64') }
      }
      const format = payload?.format === 'json' ? 'json' : 'markdown'
      return sessions.export(String(payload?.sessionId ?? ''), format)
    },
    'session.import': async (payload) => sessions.importSessions(payload ?? {}),
    'session.share': async (payload) =>
      sessions.share(
        String(payload?.sessionId ?? ''),
        typeof payload?.ttlHours === 'number' ? payload.ttlHours : undefined,
      ),
    'session.unshare': async (payload) => sessions.unshare(String(payload?.sessionId ?? '')),
    'session.shared': async (payload) => sessions.shared(String(payload?.token ?? '')),
    'session.regenerate': async (payload) => sessions.regenerate(String(payload?.sessionId ?? '')),
    'session.forkAt': async (payload) =>
      sessions.forkAt(String(payload?.sessionId ?? ''), Number(payload?.seq ?? 0)),
    'session.trace': async (payload) =>
      sessions.trace(String(payload?.sessionId ?? ''), typeof payload?.limit === 'number' ? payload.limit : 500),
    // P2-5：调用链火焰图（turn → step → tool 树 + 耗时）。
    'session.traceTree': async (payload) =>
      sessions.traceTree(String(payload?.sessionId ?? ''), typeof payload?.limit === 'number' ? payload.limit : 2_000),
    // P2-9：最近一回合的分段耗时（模型 / 工具 / 总计）。
    'session.turnTiming': async (payload) => ({
      timing: sessions.turnTimingFor(
        String(payload?.sessionId ?? ''),
        typeof payload?.turn === 'number' ? payload.turn : undefined,
      ),
    }),
    'session.editMessage': async (payload) =>
      sessions.editMessage(String(payload?.sessionId ?? ''), String(payload?.content ?? ''), {
        ...(typeof payload?.messageId === 'string' ? { messageId: payload.messageId } : {}),
        ...(typeof payload?.seq === 'number' ? { seq: payload.seq } : {}),
      }),
    'session.rollbackToMessage': async (payload) =>
      sessions.rollbackToMessage(
        String(payload?.sessionId ?? ''),
        Number(payload?.seq ?? 0),
        payload?.exclusive === true,
      ),
    // P3-40：框架的消息「分支」按钮会带 atSeq；之前 RPC 忽略它，永远整会话
    // 克隆。带上 atSeq 时走 forkAt，从该条消息处真正分叉。
    'session.fork': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const atSeq =
        typeof payload?.atSeq === 'number' && Number.isFinite(payload.atSeq)
          ? Math.max(0, Math.floor(payload.atSeq))
          : undefined
      return atSeq === undefined ? sessions.fork(sessionId) : sessions.forkAt(sessionId, atSeq)
    },
    // ---------------------------------------------------------- session 访问模式
    // composer 的三档访问模式（仅可查看 / 工作区内修改 / 完全权限）。
    // 读面走 toolPermissions 的会话级 Map；写面同时落 settings 命名空间
    // `session-access-mode`（启动时由 index.ts 恢复回 Map）。
    'session.accessMode.get': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      return { mode: getSessionAccessMode(sessionId), defaultMode: DEFAULT_SESSION_ACCESS_MODE, policy: resolvePolicy(getSessionAccessMode(sessionId)) }
    },
    'session.accessMode.set': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      const requested = normalizeSessionAccessMode(payload?.mode)
      if (requested === undefined) {
        throw new RpcFailure('bad-request', 'mode must be one of read-only | workspace-write | danger-full-access', {
          issues: ['mode must be one of read-only | workspace-write | danger-full-access'],
        })
      }
      // 信任层级夹取：server 模式下完全权限不可用，持久化也存夹取后的值。
      const mode = clampAccessMode(requested)
      const ns = 'session-access-mode'
      const current = settings.value<unknown>(ns)
      const container =
        typeof current === 'object' && current !== null && !Array.isArray(current)
          ? (current as Record<string, unknown>)
          : {}
      const existing =
        typeof container.modes === 'object' && container.modes !== null && !Array.isArray(container.modes)
          ? { ...(container.modes as Record<string, unknown>) }
          : {}
      existing[sessionId] = mode
      settings.update(ns, { modes: existing })
      // 先落盘再改内存：落盘失败时客户端收不到成功回执，运行期保持旧模式。
      const previous = getSessionAccessMode(sessionId)
      setSessionAccessMode(sessionId, mode)
      if (previous !== mode) {
        auditLog.record({
          type: 'access-mode.changed',
          sessionId,
          actor: 'user',
          target: 'session.accessMode',
          outcome: 'ok',
          data: { from: previous, to: mode },
        })
      }
      return { mode }
    },
    // ---------------------------------------------------------- 信任层级
    // local / server / auto。server 是硬上限：完全权限不可用、shell 与
    // 工具联网关闭、写 / 执行 / 联网逐次审批。详见 services/trustPolicy.ts。
    'trust.get': async () => ({
      tier: getConfiguredTier(),
      resolved: resolvePolicy(DEFAULT_SESSION_ACCESS_MODE),
    }),
    'trust.set': async (payload) => {
      const tier = String(payload?.tier ?? '') as TrustTier
      if (tier !== 'local' && tier !== 'server' && tier !== 'auto') {
        throw new RpcFailure('bad-request', 'tier must be one of local | server | auto', {
          issues: ['tier must be one of local | server | auto'],
        })
      }
      const previous = getConfiguredTier()
      setConfiguredTier(tier)
      settings.update('trust', { tier })
      auditLog.record({
        type: 'trust-tier.changed',
        actor: 'user',
        target: 'trust',
        outcome: 'ok',
        data: { from: previous, to: tier },
      })
      return { tier, resolved: resolvePolicy(DEFAULT_SESSION_ACCESS_MODE) }
    },
    'session.prompt': async (payload) => sessions.prompt(String(payload?.sessionId ?? ''), payload ?? {}),
    'session.state': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      return { state: sessions.stateOf(sessionId), running: sessions.list().items.find((item) => item.sessionId === sessionId)?.running === true }
    },
    'session.resume': async (payload) => sessions.resume(String(payload?.sessionId ?? '')),
    // P1-6：stopped 终态只续未完成步骤（已完成的不重跑）。
    'session.continue': async (payload) => sessions.resume(String(payload?.sessionId ?? ''), 'continue'),
    // 上下文预算（P1-1）：占用环 / 分项构成 / 压缩线。
    'session.contextUsage': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      return { usage: sessions.contextUsage(sessionId) }
    },
    // 立即压缩（P1-2）：把当前历史概括成摘要，清空 llmMessages；压缩前打检查点。
    'session.compact': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      return sessions.compact(sessionId)
    },
    // 上下文清理（P1-3）：按轮次移出 / 放回 / 清空 / 撤销。
    'session.contextExclude': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      const turns = Array.isArray(payload?.turns) ? payload.turns.filter((item: unknown): item is number => typeof item === 'number') : []
      return sessions.contextExclude(sessionId, turns)
    },
    'session.contextInclude': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      const turns = Array.isArray(payload?.turns) ? payload.turns.filter((item: unknown): item is number => typeof item === 'number') : []
      return sessions.contextInclude(sessionId, turns)
    },
    'session.contextClear': async (payload) => sessions.contextClear(String(payload?.sessionId ?? '')),
    'session.contextUndo': async (payload) => sessions.contextUndo(String(payload?.sessionId ?? '')),
    // 消息排队（P1-5）：运行中提交走「下一轮排队」，当前回合结束后逐条执行。
    'session.enqueue': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      const content = typeof payload?.content === 'string' ? payload.content : ''
      if (content.trim().length === 0) {
        throw new RpcFailure('bad-request', 'content is required', { issues: ['content is required'] })
      }
      return sessions.enqueue(sessionId, {
        content,
        ...(typeof payload?.requestId === 'string' ? { requestId: payload.requestId } : {}),
        ...(typeof payload?.provider === 'string' && typeof payload?.model === 'string'
          ? {
              model: {
                provider: payload.provider,
                model: payload.model,
                ...(typeof payload?.reasoningEffort === 'string' ? { reasoningEffort: payload.reasoningEffort } : {}),
              },
            }
          : {}),
      })
    },
    'session.queue.list': async (payload) => sessions.queueView(String(payload?.sessionId ?? '')),
    'session.queue.update': async (payload) => sessions.queueUpdate(
      String(payload?.sessionId ?? ''),
      String(payload?.id ?? ''),
      {
        ...(typeof payload?.content === 'string' ? { content: payload.content } : {}),
        ...(typeof payload?.config === 'object' && payload.config !== null ? { config: payload.config } : {}),
      },
    ),
    'session.queue.remove': async (payload) => sessions.queueRemove(
      String(payload?.sessionId ?? ''),
      String(payload?.id ?? ''),
    ),
    'session.queue.reorder': async (payload) => sessions.queueReorder(
      String(payload?.sessionId ?? ''),
      Array.isArray(payload?.ids) ? payload.ids.filter((item: unknown): item is string => typeof item === 'string') : [],
    ),
    'session.queue.resume': async (payload) => sessions.queueResume(String(payload?.sessionId ?? '')),
    // P1-7：会话备注（user 通道）。
    'session.setNote': async (payload) => sessions.setNote(
      String(payload?.sessionId ?? ''),
      String(payload?.note ?? ''),
    ),
    // P1-10：回合级预算护栏。0 / 缺省 = 不限。
    'session.setBudget': async (payload) => sessions.setBudget(
      String(payload?.sessionId ?? ''),
      typeof payload?.budgetTokens === 'number' ? payload.budgetTokens : undefined,
      typeof payload?.budgetCost === 'number' ? payload.budgetCost : undefined,
    ),
    // P2-2：绑定 / 解绑提示词包（只允许已发布版本）。
    'session.bindPromptPack': async (payload) => sessions.bindPromptPack(
      String(payload?.sessionId ?? ''),
      typeof payload?.packId === 'string' && payload.packId.length > 0 ? payload.packId : undefined,
    ),
    // P5-7：租户信息（进程级隔离；共享进程租户隔离未实现）。
    'tenant.info': async () => tenantInfo(),
    'tenant.select': async (payload) =>
      selectTenant({
        ...(typeof payload?.id === 'string' ? { id: payload.id } : {}),
        ...(payload?.limits !== null && typeof payload?.limits === 'object' ? { limits: payload.limits } : {}),
      }),
    // P5-9：advisory 漏洞库同步 / 状态。未配置镜像时返回 no-source，不伪造成功。
    'advisory.sync': async (payload) => {
      const service = advisorySync ?? new AdvisorySyncService()
      return service.sync(payload?.force === true)
    },
    'advisory.status': async () => {
      const service = advisorySync ?? new AdvisorySyncService()
      return service.status()
    },
    'session.checkpoint': async (payload) => sessions.checkpoint(String(payload?.sessionId ?? '')),
    'session.rollback': async (payload) =>
      sessions.rollback(String(payload?.sessionId ?? ''), String(payload?.checkpointId ?? '')),
    'session.checkpoints': async (payload) => sessions.checkpoints(String(payload?.sessionId ?? '')),
    'session.attachment': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      // 官方 readAttachment 用 `{ sessionId, attachmentId }` 读图；写分支用 `data` 上传。
      // 客户端 UNARY_VALUE_SCHEMAS 对两种调用都要求 sessionAttachmentValueSchema。
      if (typeof payload?.attachmentId === 'string' && payload.attachmentId.length > 0 && payload.data === undefined) {
        return sessions.readAttachment(sessionId, payload.attachmentId)
      }
      const data = typeof payload?.data === 'string' ? payload.data : ''
      const name = typeof payload?.name === 'string' ? payload.name : undefined
      const mimeType = typeof payload?.mimeType === 'string' ? payload.mimeType : undefined
      return sessions.uploadAttachmentValue(sessionId, { data, ...(name === undefined ? {} : { name }), ...(mimeType === undefined ? {} : { mimeType }) })
    },
    'session.updateQueue': async (payload) => {
      // P0-3：框架的 QueueDock 通过这个 RPC 做编辑 / 撤回 / 逐条插话。之前是
      // 空实现（永远 accepted 但什么也不做），客户端操作静默失效。
      const sessionId = String(payload?.sessionId ?? '')
      const itemId = String(payload?.itemId ?? '')
      const action = payload?.action as
        | { kind?: unknown; content?: Array<{ type?: unknown; text?: unknown }> }
        | undefined
      const kind = action?.kind
      if (kind === 'edit') {
        const text = (Array.isArray(action?.content) ? action.content : [])
          .filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text)
          .join('')
        sessions.queueUpdate(sessionId, itemId, { content: text })
      } else if (kind === 'remove') {
        sessions.queueRemove(sessionId, itemId)
      } else if (kind === 'steer') {
        sessions.queueSteer(sessionId, itemId)
      } else {
        throw new RpcFailure('bad-request', `unknown queue action "${String(kind)}"`, { sessionId, itemId })
      }
      return { accepted: true }
    },
    'session.cancel': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      // 停止一轮时，若正挂着 ask_user_question，立即按取消落地（发 resolved(cancelled)，
      // 拒掉挂起的工具 Promise），否则这一轮会一直等到问答超时。
      questionService.cancel(sessionId)
      // 同理撤销该会话所有未决工具审批：否则 cancel 只中断 LLM 流，
      // 工具循环还挂在 approval/requested 上直到 10 分钟超时。
      const plansService = plans as { cancelAllForSession?: (id: string) => unknown } | undefined
      try {
        plansService?.cancelAllForSession?.(sessionId)
      } catch (error) {
        console.warn('[wexora-server] 撤销未决审批失败：', error)
      }
      return sessions.cancel(sessionId)
    },

    // ---------------------------------------------------------- subagent
    // 真实实现由 `methods/subagents.ts` 覆盖（它内部 new SubagentService(sessions)）。
    // 下面的 stub 只在那个模块尚未落盘时兜底，保持接线前的行为。
    'subagent.list': async () => ({ entries: [], parentAvailable: false }),
    'subagent.history': async () => ({ events: [], hasMore: false }),
    'subagent.prompt': async () => {
      throw new RpcFailure('internal', 'subagent prompt is not implemented yet', {})
    },
    'subagent.interrupt': async () => ({ accepted: true }),

    // ---------------------------------------------------------- skills
    'skill.list': async (payload) => {
      const workspace = payload?.workspace === undefined ? undefined : String(payload.workspace)
      return skills.listForSession(workspace)
    },
    'skill.stats': async () => skills.stats(),
    // 市场目录：魔搭社区 / Hugging Face / 内置。`entries` 保留旧协议字段。
    'skillMarket.sources': async () => ({ sources: listMarketSources('skill') }),
    'skillMarket.list': async (payload) => {
      const input = {
        source: typeof payload?.source === 'string' ? payload.source : undefined,
        query: typeof payload?.query === 'string' ? payload.query : undefined,
        page: typeof payload?.page === 'number' ? payload.page : undefined,
        pageSize: typeof payload?.pageSize === 'number' ? payload.pageSize : undefined,
      }
      if (payload?.cachedOnly === true) {
        const cached = peekSkillMarket(input)
        if (cached !== undefined) return { ...cached, entries: cached.items }
      }
      const page = await searchSkillMarket(input)
      return { ...page, entries: page.items }
    },
    'skillMarket.detail': async (payload) => {
      const source = String(payload?.source ?? '')
      const id = String(payload?.id ?? '')
      if (source.length === 0 || id.length === 0) {
        throw new RpcFailure('bad-request', 'source and id are required', {})
      }
      return getSkillMarketEntry(source, id, { download: true })
    },
    'skillMarket.install': async (payload) => {
      const source = String(payload?.source ?? '')
      const id = String(payload?.id ?? '')
      // 旧协议：只传 id，按内置技能安装。
      if (source.length === 0) {
        const entry = findSkillMarketEntry(id)
        if (entry === undefined) {
          throw new RpcFailure('bad-request', `skill not found: ${id}`, {
            issues: ['skill not found'],
          })
        }
        const markdown = buildSkillMarkdown(entry.name, entry.description, entry.instruction, {
          allowedTools: entry.allowed_tools,
          category: entry.category,
          tags: entry.tags,
          version: entry.version,
        })
        const name = String(payload?.name ?? entry.name).trim() || entry.name
        const written = writeSkillMarkdown(name, name === entry.name ? markdown : renameSkillMarkdown(markdown, name), {
          replace: payload?.replace === true,
        })
        return {
          skill: {
            id: written.path,
            name: written.name,
            description: written.description,
            source: 'local',
            category: entry.category,
            tags: entry.tags,
            version: entry.version,
            marketSource: 'builtin',
            marketId: `builtin:${entry.id}`,
          },
        }
      }
      const { entry, markdown } = await getSkillMarketEntry(source, id, { download: true })
      // 有些市场条目的 README / 正文是空的（ModelScope 的 ReadMeContent 经常为空）。
      // 以前这里直接报「技能正文为空」，用户装上了一个永远用不了的技能；
      // 现在回退到条目自带的说明，至少让技能可见、可被模型按需加载。
      const downloaded = markdown?.trim() ?? ''
      const fallbackInstruction = [
        entry.instruction ?? '',
        entry.description,
        entry.detailUrl.length > 0 ? `来源：${entry.detailUrl}` : '',
      ].filter((part) => part.length > 0).join('\n\n')
      const body = downloaded.length > 0
        ? markdown as string
        : buildSkillMarkdown(entry.name, entry.description, fallbackInstruction, {
            allowedTools: entry.allowed_tools,
            category: entry.category,
            tags: entry.tags,
            version: entry.version,
          })
      let parsed: ReturnType<typeof parseSkillMarkdown>
      try {
        parsed = parseSkillMarkdown(body)
      } catch (error) {
        throw new RpcFailure('bad-request', error instanceof Error ? error.message : String(error), {
          issues: ['invalid skill markdown'],
        })
      }
      const name = String(payload?.name ?? parsed.name ?? entry.name).trim()
      if (name.length === 0) throw new RpcFailure('bad-request', 'skill name is required', {})
      // 市场正文原样落盘；用户改了安装名时同步改 frontmatter，避免
      // 「本地技能」页显示的名字和目录名对不上。
      const content = name === parsed.name ? body : renameSkillMarkdown(body, name)
      const written = writeSkillMarkdown(name, content, { replace: payload?.replace === true })
      return {
        skill: {
          id: written.path,
          name: written.name,
          description: written.description || entry.description,
          source: 'local',
          category: parsed.category || entry.category,
          tags: parsed.tags.length > 0 ? parsed.tags : entry.tags,
          version: parsed.version || entry.version,
          marketSource: source,
          marketId: entry.id,
        },
      }
    },
    'skillMarket.refresh': async () => {
      clearMarketCache()
      return { cleared: true }
    },
    'skill.rescan': async (payload) => {
      const workspace = payload?.workspace === undefined ? undefined : String(payload.workspace)
      return skills.rescan(workspace)
    },
    'skill.create': async (payload) => skills.create(payload ?? {}),
    'skill.update': async (payload) => skills.update(String(payload?.id ?? ''), payload?.patch ?? {}),
    'skill.remove': async (payload) => skills.remove(String(payload?.id ?? '')),
    // P2-6：技能商店更新检查 / 三方合并 / 回滚。
    'skill.checkUpdates': async () => skills.checkUpdates(),
    'skill.merge': async (payload) => skills.merge(
      String(payload?.id ?? ''),
      payload?.strategy === 'ours' || payload?.strategy === 'manual' ? payload.strategy : 'theirs',
      typeof payload?.manualText === 'string' ? payload.manualText : undefined,
    ),
    'skill.rollback': async (payload) => skills.rollback(String(payload?.id ?? '')),
    // P6-09：搜索 / 启停 / 复制 / 导出 / 校验 / 依赖检查。
    'skill.search': async (payload) => skills.search(
      String(payload?.query ?? ''),
      {
        ...(typeof payload?.category === 'string' ? { category: payload.category } : {}),
        ...(typeof payload?.tag === 'string' ? { tag: payload.tag } : {}),
        ...(payload?.source === 'local' || payload?.source === 'user' ? { source: payload.source } : {}),
        ...(typeof payload?.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
      },
    ),
    'skill.setEnabled': async (payload) => skills.setEnabled(String(payload?.id ?? ''), payload?.enabled === true),
    'skill.duplicate': async (payload) => skills.duplicate(
      String(payload?.id ?? ''),
      typeof payload?.name === 'string' ? payload.name : undefined,
    ),
    'skill.export': async (payload) => skills.exportSkill(String(payload?.id ?? '')),
    'skill.validate': async (payload) => skills.validate(String(payload?.text ?? '')),
    'skill.validateDependencies': async () => skills.validateDependencies(),

    // ---------------------------------------------------------- 本地技能目录
    // 「MCP 与技能」页的本地技能：目录清单 / 读取 / 删除 / 导入（文件夹、ZIP）。
    // 与上面的 `skill.*` 分开：那组面向会话（模型可用清单与注入），这组是
    // 磁盘上的技能目录维护。导入的条目由 SkillService 并入技能面。
    'skillDir.list': async () => ({ skills: skills.listDirectorySkills() }),
    'skillDir.read': async (payload) => {
      const target = String(payload?.path ?? '')
      if (target.length === 0) throw new RpcFailure('invalid-path', 'path is required', {})
      return readSkill(target)
    },
    'skillDir.remove': async (payload) => {
      const target = String(payload?.path ?? '')
      if (target.length === 0) throw new RpcFailure('invalid-path', 'path is required', {})
      deleteSkill(target)
      return { removed: true }
    },
    'skillDir.path': async () => ({ path: skillsDirectory() }),
    // 文件夹导入：壳侧原生选择器给出路径，服务端复制进技能目录。
    'skillDir.importDirs': async (payload) => {
      const paths = asStringArray(payload?.paths)
      if (paths.length === 0) throw new RpcFailure('invalid-paths', 'paths is required', {})
      const imported: string[] = []
      const skipped: Array<{ name: string; reason: string }> = []
      for (const item of paths) {
        const result = importSkillDirectory(item)
        imported.push(...result.imported)
        skipped.push(...result.skipped)
      }
      return { imported, skipped }
    },
    // ZIP 导入：壳侧选择器给出 .zip 路径，服务端解包（store / deflate）。
    'skillDir.importZips': async (payload) => {
      const paths = asStringArray(payload?.paths)
      if (paths.length === 0) throw new RpcFailure('invalid-paths', 'paths is required', {})
      const imported: string[] = []
      const skipped: Array<{ name: string; reason: string }> = []
      for (const item of paths) {
        const result = importSkillZip(item)
        imported.push(...result.imported)
        skipped.push(...result.skipped)
      }
      return { imported, skipped }
    },

    // ---------------------------------------------------------- mcp（Wexora 扩展）
    // 市场目录：魔搭社区 / Hugging Face 的 MCP 广场。连接 = 按条目配置建
    // 本地 MCP 记录（随后可测试 / 编辑 / 删除）。
    'mcpMarket.sources': async () => ({ sources: listMarketSources('mcp') }),
    'mcpMarket.list': async (payload) => {
    const input = {
      source: typeof payload?.source === 'string' ? payload.source : undefined,
      query: typeof payload?.query === 'string' ? payload.query : undefined,
      page: typeof payload?.page === 'number' ? payload.page : undefined,
      pageSize: typeof payload?.pageSize === 'number' ? payload.pageSize : undefined,
    }
    if (payload?.cachedOnly === true) {
      const cached = peekMcpMarket(input)
      if (cached !== undefined) return cached
    }
    return searchMcpMarket(input)
  },
    'mcpMarket.detail': async (payload) => ({
      entry: await getMcpMarketEntry(String(payload?.source ?? ''), String(payload?.id ?? '')),
    }),
    'mcpMarket.connect': async (payload) => {
      const entry = await getMcpMarketEntry(String(payload?.source ?? ''), String(payload?.id ?? ''))
      if (!entry.connectable) {
        throw new RpcFailure('bad-request', `该市场条目没有可用的连接配置：${entry.name}`, {
          issues: ['missing mcp config'],
        })
      }
      // 保留 SSE：后端 `McpSession.forSse` 已完整实现，降级成 http 会导致握手必然失败。
      const transport = entry.transport === 'stdio' ? 'stdio' : entry.transport === 'sse' ? 'sse' : 'http'
      const location = transport === 'stdio' ? 'env' : 'header'
      const headers: Record<string, string> = { ...entry.headers }
      const env: Record<string, string> = { ...entry.env }
      // schema 默认值先落进配置；否则「有默认值的可选参数」也会被当成未填写。
      for (const param of entry.requiredParams) {
        if (param.default === undefined || param.default.length === 0) continue
        const target = param.location === 'env' ? env : param.location === 'header' ? headers : undefined
        if (target !== undefined && target[param.name] === undefined) target[param.name] = param.default
      }
      Object.assign(headers, stringRecord(payload?.headers))
      Object.assign(env, stringRecord(payload?.env))
      // 只校验当前传输真正用到的必填参数（之前把 HTTP header 与 stdio env 混在一起误拦截）。
      const required = entry.requiredParams.filter((param) => param.required && param.location === location)
      const provided = location === 'env' ? env : headers
      const providedKeys = new Set(Object.keys(provided).map((key) => key.toLowerCase()))
      const missing = required.filter((param) => !providedKeys.has(param.name.toLowerCase()))
      if (missing.length > 0) {
        const names = missing.map((param) => `${param.name}（${param.location === 'env' ? '环境变量' : '请求头'}）`)
        throw new RpcFailure(
          'bad-request',
          `该服务需要填写 ${names.join('、')}，请点「配置」填写后再连接`,
          { issues: ['missing required params'], params: missing.map((param) => param.name) },
        )
      }
      if (transport === 'stdio') assertStdioCommandAvailable(entry.command)
      const name = uniqueMcpName(entry.name, payload?.name, mcp.list().map((item) => item.name))
      // Bearer token 写入凭据库，mcp-servers.json 只保留引用。
      const auth = materializeAuthInput(payload?.auth, `${entry.id}:${name}`, credentials)
      if (auth?.type === 'bearer' && auth.tokenRef !== undefined && credentials.resolve(auth.tokenRef) === undefined) {
        throw new RpcFailure('bad-request', `凭据引用不存在：${auth.tokenRef}`, {})
      }
      const server = mcp.create({
        name,
        transport,
        ...(transport === 'stdio'
          ? { command: entry.command, args: entry.args, env }
          : { url: entry.url, headers }),
        ...(auth === undefined ? {} : { auth }),
        note: `来自${entry.source === 'modelscope' ? '魔搭社区' : 'Hugging Face'} · ${entry.id}`,
        category: entry.category,
      })
      return { server }
    },
    'mcpMarket.refresh': async () => {
      clearMarketCache()
      return { cleared: true }
    },
    'mcp.list': async () => ({ servers: mcp.list() }),
    'mcp.get': async (payload) => mcp.get(String(payload?.id ?? '')),
    'mcp.create': async (payload) => {
      const input = payload ?? {}
      const auth = materializeAuthInput(input.auth, `${input.name ?? ''}:${Date.now()}:${Math.random()}`, credentials)
      return mcp.create({ ...input, ...(auth === undefined ? {} : { auth }) })
    },
    'mcp.update': async (payload) => {
      const id = String(payload?.id ?? '')
      const patch = payload?.patch ?? {}
      const auth = materializeAuthInput(patch.auth, `${id}:${Date.now()}`, credentials)
      return mcp.update(id, { ...patch, ...(auth === undefined ? {} : { auth }) })
    },
    'mcp.remove': async (payload) => mcp.remove(String(payload?.id ?? '')),
    'mcp.test': async (payload) => mcp.test(String(payload?.id ?? '')),
    'mcp.refresh': async (payload) => mcp.refresh(String(payload?.id ?? '')),
    'mcp.searchTools': async (payload) => ({
      tools: mcp.searchTools(String(payload?.query ?? '')),
    }),
    'mcp.resources': async (payload) => mcp.resources(String(payload?.id ?? '')),
    // P6-09：resource templates（`resources/templates/list`）。
    'mcp.resourceTemplates': async (payload) => mcp.resourceTemplates(String(payload?.id ?? '')),
    'mcp.readResource': async (payload) =>
      mcp.readResource(String(payload?.id ?? ''), String(payload?.uri ?? '')),
    'mcp.prompts': async (payload) => mcp.prompts(String(payload?.id ?? '')),
    'mcp.getPrompt': async (payload) =>
      mcp.getPrompt(
        String(payload?.id ?? ''),
        String(payload?.name ?? ''),
        (payload?.args ?? {}) as Record<string, unknown>,
      ),
    'mcp.health': async () => mcp.health(),
    // P1-8：交互式 OAuth（authorizationCode + PKCE / device flow）与 token 刷新。
    'mcp.beginAuth': async (payload) => mcp.beginAuth(String(payload?.id ?? '')),
    'mcp.completeAuth': async (payload) =>
      mcp.completeAuth(String(payload?.id ?? ''), {
        ...(typeof payload?.code === 'string' ? { code: payload.code } : {}),
        ...(typeof payload?.state === 'string' ? { state: payload.state } : {}),
        ...(typeof payload?.deviceCode === 'string' ? { deviceCode: payload.deviceCode } : {}),
        ...(typeof payload?.intervalMs === 'number' ? { intervalMs: payload.intervalMs } : {}),
        ...(typeof payload?.expiresIn === 'number' ? { expiresIn: payload.expiresIn } : {}),
      }),
    'mcp.authStatus': async (payload) => mcp.authStatus(String(payload?.id ?? '')),
    'mcp.revokeAuth': async (payload) => mcp.revokeAuth(String(payload?.id ?? '')),
    // ---------------------------------------------------------- jobs（Wexora 扩展）
    'job.list': async (payload) => jobs.list(Boolean(payload?.includeFinished ?? payload?.include_finished)),
    // P2-7：任务中心（跨类型统一视图 + 游标分页 + CAS 取消）。
    'taskCenter.list': async (payload) => taskCenter.list({
      ...(Array.isArray(payload?.status) ? { status: payload.status.filter((item: unknown): item is 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' => typeof item === 'string') } : {}),
      ...(Array.isArray(payload?.kind) ? { kind: payload.kind.filter((item: unknown): item is 'turn' | 'workflow' | 'subagent' | 'schedule' | 'job' => typeof item === 'string') } : {}),
      ...(typeof payload?.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
      ...(typeof payload?.cursor === 'number' ? { cursor: payload.cursor } : {}),
      ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
    }),
    'taskCenter.get': async (payload) => ({ task: taskCenter.get(String(payload?.id ?? '')) }),
    'taskCenter.cancel': async (payload) => taskCenter.cancel(
      String(payload?.id ?? ''),
      typeof payload?.expectedRevision === 'number' ? payload.expectedRevision : undefined,
    ),
    'taskCenter.prune': async (payload) => taskCenter.prune(typeof payload?.keep === 'number' ? payload.keep : 200),
    'job.get': async (payload) => jobs.get(String(payload?.id ?? payload?.jobId ?? '')),
    'job.output': async (payload) => jobs.output(
      String(payload?.id ?? payload?.jobId ?? ''),
      typeof payload?.tailBytes === 'number' ? payload.tailBytes : 8000,
      payload?.sinceOffset === undefined ? undefined : Number(payload.sinceOffset),
    ),
    'job.stop': async (payload) => jobs.stop(String(payload?.id ?? payload?.jobId ?? ''), Boolean(payload?.force)),

    // ---------------------------------------------------------- workflows（Wexora 扩展）
    'workflow.list': async () => ({ workflows: workflows.list() }),
    'workflow.get': async (payload) => workflows.get(String(payload?.id ?? '')),
    'workflow.validate': async (payload) => workflows.validateDefinition(payload?.workflow ?? {}),
    'workflow.save': async (payload) => workflows.save(payload?.workflow ?? {}, Boolean(payload?.overwrite)),
    'workflow.remove': async (payload) => workflows.remove(String(payload?.id ?? '')),
    'workflow.run': async (payload) => {
      // P0-7：UI 触发时可能不带 sessionId；回落到最近活跃的会话，让工作流
      // 节点里的写 / 执行工具能过执行闸门（否则一律被判「需要审批」）。
      const requested = payload?.sessionId === undefined ? '' : String(payload.sessionId)
      const fallback = requested.length > 0 ? requested : (sessions.list().items[0]?.sessionId ?? '')
      return workflows.run(
        String(payload?.id ?? ''),
        isRecord(payload?.inputs) ? (payload.inputs as Record<string, unknown>) : {},
        fallback,
      )
    },
    'workflow.runs': async (payload) => workflows.listRuns(payload?.id === undefined ? undefined : String(payload.id)),
    'workflow.runGet': async (payload) => workflows.getRun(String(payload?.runId ?? '')),
    'workflow.resume': async (payload) =>
      payload?.decision !== undefined
        ? workflows.resumeWithDecision(String(payload?.runId ?? ''), String(payload.decision))
        : workflows.resume(String(payload?.runId ?? '')),
    'workflow.history': async (payload) => workflows.history(String(payload?.id ?? '')),
    'workflow.rollback': async (payload) =>
      workflows.rollback(String(payload?.id ?? ''), String(payload?.version ?? '')),
    'workflow.runEvents': async (payload) => workflows.events(String(payload?.runId ?? '')),
    // P5-6：checkpoint 摘要（已完成 / 待执行 / 失败节点），UI 与运维面板用。
    'workflow.checkpoint': async (payload) => workflows.checkpoint(String(payload?.runId ?? '')),

    // ---------------------------------------------------------- 定时调度
    'schedule.list': async () => (scheduler as SchedulerService).list(),
    'schedule.create': async (payload) =>
      (scheduler as SchedulerService).create({
        name: String(payload?.name ?? ''),
        workflowId: String(payload?.workflowId ?? ''),
        ...(payload?.intervalMs === undefined ? {} : { intervalMs: Number(payload.intervalMs) }),
        ...(typeof payload?.cron === 'string' && payload.cron.length > 0 ? { cron: payload.cron } : {}),
        ...(payload?.enabled === undefined ? {} : { enabled: payload.enabled === true }),
        ...(typeof payload?.retryMax === 'number' ? { retryMax: payload.retryMax } : {}),
        ...(Array.isArray(payload?.retryBackoffMs)
          ? { retryBackoffMs: payload.retryBackoffMs.filter((item: unknown): item is number => typeof item === 'number') }
          : {}),
        ...(typeof payload?.disableAfterFailures === 'number'
          ? { disableAfterFailures: payload.disableAfterFailures }
          : {}),
      }),
    'schedule.remove': async (payload) => ({ removed: (scheduler as SchedulerService).remove(String(payload?.id ?? '')) }),
    'schedule.setEnabled': async (payload) => ({
      schedule: (scheduler as SchedulerService).setEnabled(String(payload?.id ?? ''), payload?.enabled === true),
    }),
    'schedule.runNow': async (payload) => (scheduler as SchedulerService).runNow(String(payload?.id ?? '')),

    // ---------------------------------------------------------- 远程 A2A（P4-8 / C-1）
    // 远端 agent 的任务入口：建一次性会话 → 跑完 → 删会话 → 返回最终文本。
    // 协议是 ClientRequest 信封（`{type:'client-request', rpcId, method, payload}`），
    // 消费 `tools`（子会话工具白名单）、`budget`（预算）与 `requestId`（幂等键）。
    'agent.task': async (payload) => runRemoteAgentTask(payload, sessions),

    // ---------------------------------------------------------- git 安全网（P0-3）
    // 工具面（git_status / git_diff / …）是给 agent 用的；这里给 UI 一份读面，
    // 让用户能在「版本」标签页里看到状态、打快照、回滚。
    'git.status': async (payload) => {
      const cwd = sessions.cwdOf(gitSessionId(payload)) ?? ''
      if (cwd.length === 0) return { available: false, reason: 'no-session' }
      if (!(await isGitRepo(cwd))) return { available: false, reason: 'not-a-repo' }
      return { available: true, ...(await gitStatus(cwd)) }
    },
    'git.diff': async (payload) => {
      const cwd = sessions.cwdOf(gitSessionId(payload)) ?? ''
      if (cwd.length === 0) return { available: false, reason: 'no-session' }
      const path = typeof payload?.path === 'string' ? payload.path : undefined
      const diff = await gitDiff({ cwd, ...(path === undefined ? {} : { paths: [path] }) })
      return { available: true, diff }
    },
    'git.log': async (payload) => {
      const cwd = sessions.cwdOf(gitSessionId(payload)) ?? ''
      if (cwd.length === 0) return { available: false, reason: 'no-session' }
      const limit = typeof payload?.limit === 'number' ? payload.limit : 20
      return { available: true, entries: await gitLog(cwd, limit) }
    },
    'git.checkpoint': async (payload) => {
      const cwd = sessions.cwdOf(gitSessionId(payload)) ?? ''
      if (cwd.length === 0) throw new RpcFailure('bad-request', 'no session', { issues: ['no session'] })
      const label = typeof payload?.label === 'string' && payload.label.trim().length > 0 ? payload.label.trim() : `checkpoint-${Date.now()}`
      return { checkpoint: await gitCheckpoint(cwd, label) }
    },
    'git.restore': async (payload) => {
      const cwd = sessions.cwdOf(gitSessionId(payload)) ?? ''
      if (cwd.length === 0) throw new RpcFailure('bad-request', 'no session', { issues: ['no session'] })
      const paths = Array.isArray(payload?.paths) ? payload.paths.filter((item: unknown): item is string => typeof item === 'string') : []
      if (paths.length === 0) throw new RpcFailure('bad-request', 'paths is required', { issues: ['paths is required'] })
      const ref = typeof payload?.ref === 'string' && payload.ref.trim().length > 0 ? payload.ref.trim() : 'HEAD'
      return { restored: await gitRestore(cwd, paths, ref) }
    },

    // ---------------------------------------------------------- 事件触发
    'trigger.list': async () => (triggers as TriggerService).list(),
    'trigger.create': async (payload) => {
      const type = payload?.type
      if (type !== 'file' && type !== 'message' && type !== 'webhook') {
        throw new RpcFailure('bad-request', 'type must be file | message | webhook', {
          issues: ['type must be file | message | webhook'],
        })
      }
      return (triggers as TriggerService).create({
        name: String(payload?.name ?? ''),
        type: type as TriggerType,
        workflowId: String(payload?.workflowId ?? ''),
        ...(payload?.config !== null && typeof payload?.config === 'object'
          ? { config: payload.config as Record<string, unknown> }
          : {}),
        ...(payload?.enabled === undefined ? {} : { enabled: payload.enabled === true }),
      })
    },
    'trigger.remove': async (payload) => ({ removed: (triggers as TriggerService).remove(String(payload?.id ?? '')) }),
    'trigger.setEnabled': async (payload) => ({
      trigger: (triggers as TriggerService).setEnabled(String(payload?.id ?? ''), payload?.enabled === true),
    }),
    'trigger.fire': async (payload) => (triggers as TriggerService).fire(String(payload?.id ?? '')),

    // ---------------------------------------------------------- 工作流模板
    'workflowTemplate.list': async () => ({ templates: listWorkflowTemplates() }),
    'workflowTemplate.apply': async (payload) => {
      const template = findWorkflowTemplate(String(payload?.id ?? ''))
      if (template === undefined) {
        throw new RpcFailure('bad-request', `workflow template not found: ${String(payload?.id ?? '')}`, {
          issues: ['workflow template not found'],
        })
      }
      const saved = workflows.save(template.workflow, true)
      return { workflow: saved }
    },

    // ---------------------------------------------------------- agent presets
    'agentPreset.list': async () => {
      const roster = agentPresets.list()
      // 让官方 UI 的 presets.find((p) => p.isDefault) 读到设置里的真实默认值。
      const defaultId = resolveDefaultAgentPreset(settings, roster.presets)
      return {
        ...roster,
        presets: roster.presets.map((p) => ({ ...p, isDefault: p.id === defaultId })),
      }
    },
    'agentPreset.select': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const selected = agentPresets.select(sessionId, String(payload?.agentPreset ?? ''))
      // 官方语义：预设创建时固定，宿主拒绝用不同预设接管已存在会话。
      // 空白会话（history 为空）仍可改；同一预设重复选择是幂等的。
      const current = sessions.agentPresetOf(sessionId)
      if (current !== selected.agentPreset && sessions.history(sessionId, { limit: 1 }).events.length > 0) {
        throw new RpcFailure('agent-preset-locked', '已有消息的会话不能切换 Agent 预设', {
          sessionId,
          agentPreset: selected.agentPreset,
          current: current ?? null,
        })
      }
      // agentPresets.select 只校验存在性；真正让会话用上预设的是这里落库，
      // 否则 sessions.agentPresetOf 读到的仍是创建时的旧值。
      sessions.setAgentPreset(sessionId, selected.agentPreset)
      return selected
    },
    'agentPreset.read': async (payload) => agentPresets.read(String(payload?.agentPreset ?? '')),
    // P1-1 / P1-3：官方 agentPresets 语义（resolve / mount / roots / composeFrom）。
    'agentPreset.resolve': async (payload) => agentPresets.resolve(String(payload?.agentPreset ?? '')),
    'agentPreset.config': async (payload) => ({ config: agentPresets.configOf(String(payload?.agentPreset ?? '')) ?? null }),
    'agentPreset.roots': async () => ({ roots: agentPresets.rootsInfo() }),
    'agentPreset.authorable': async () => ({ authorable: agentPresets.authorable() }),
    'agentPreset.mount': async (payload) => agentPresets.mount(
      String(payload?.sessionId ?? ''),
      String(payload?.agentPreset ?? ''),
    ),
    'agentPreset.composeFrom': async (payload) => {
      const parent = String(payload?.parentSessionId ?? '')
      const child = String(payload?.sessionId ?? '')
      const preset = sessions.agentPresetOf(parent)
      if (preset === undefined) return { agentPreset: undefined }
      agentPresets.mount(child, preset)
      sessions.setAgentPreset(child, preset)
      return { agentPreset: preset }
    },
    'agentPreset.composedPreset': async (payload) => ({ agentPreset: sessions.agentPresetOf(String(payload?.sessionId ?? '')) }),
    'agentPreset.recompose': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const selected = agentPresets.mount(sessionId, String(payload?.agentPreset ?? ''))
      if (sessions.history(sessionId, { limit: 1 }).events.length > 0) {
        throw new RpcFailure('agent-preset-locked', '已有消息的会话不能切换 Agent 预设', {
          sessionId,
          agentPreset: selected.agentPreset,
        })
      }
      sessions.setAgentPreset(sessionId, selected.agentPreset)
      return selected
    },
    'agentPreset.validate': async (payload) => {
      const result = agentPresets.validate(
        String(payload?.dsl ?? ''),
        typeof payload?.id === 'string' ? payload.id : undefined,
      )
      // P4-16：预设引用的子智能体模板必须存在，否则发布后 task 工具会静默降级。
      const runtimeIssues = presetRuntimeIssues(result.config)
      return {
        ...result,
        ok: result.ok && runtimeIssues.length === 0,
        issues: [...result.issues, ...runtimeIssues],
      }
    },
    // P4-16：预设组合运行时（模板 / 工作流 / MCP / 技能 / 并发）。
    'agentPreset.runtime': async (payload) => {
      const id = String(payload?.agentPreset ?? '')
      const config = agentPresets.configOf(id)
      return { runtime: resolvePresetRuntime(config, id) }
    },
    // P1-2 Agent Studio：静态试运行（临时会话 + 最多 3 条 eval）。
    // 不调用模型，只验证预设挂载、配置解析、工具面与提示词体积，
    // 因此离线 / 无 provider 时也能给出可执行的诊断结果。
    'agentPreset.dryRun': async (payload) => {
      const id = String(payload?.agentPreset ?? '')
      const document = agentPresets.read(id)
      const config = document.config
      const tempId = `preset-dryrun-${Date.now().toString(36)}`
      sessions.create({ sessionId: tempId, agentPreset: id, title: 'preset dry-run' })
      let composed: string | undefined
      let mountDetail = 'session has no preset'
      try {
        // 真正走一次 mount：坏预设 / 不兼容预设在这里就会失败。
        const mounted = agentPresets.mount(tempId, id)
        sessions.setAgentPreset(tempId, mounted.agentPreset)
        composed = sessions.agentPresetOf(tempId)
        mountDetail = composed ?? mountDetail
      } catch (cause) {
        mountDetail = cause instanceof Error ? cause.message : String(cause)
      } finally {
        sessions.remove(tempId)
      }
      const cases = listEvalCases().cases.slice(0, 3).map((item) => ({
        id: item.id,
        prompt: item.prompt,
        expect: item.expect,
        tags: item.tags ?? [],
      }))
      const promptText = (document.content.length > 0 ? document.content : document.composition) || ''
      const tools = config.tools ?? {}
      const skills = config.skills ?? {}
      const mcp = config.mcp ?? {}
      const limits = config.limits ?? {}
      const checks = [
        { id: 'preset-readable', ok: document.broken === undefined, detail: document.broken ?? 'preset readable' },
        { id: 'preset-mounted', ok: composed === id, detail: mountDetail },
        { id: 'prompt-present', ok: promptText.trim().length > 0, detail: `${promptText.trim().length} chars` },
        { id: 'compatibility', ok: agentPresets.list().presets.find((item) => item.id === id)?.compatible !== false, detail: 'minWexoraVersion' },
        { id: 'eval-cases', ok: cases.length > 0, detail: `${cases.length} case(s)` },
      ]
      return {
        agentPreset: id,
        preset: document.name ?? id,
        mounted: composed ?? null,
        checks,
        ok: checks.every((item) => item.ok),
        estimatedPromptTokens: Math.ceil(promptText.length / 4),
        estimatedEvalTokens: cases.reduce((sum, item) => sum + Math.ceil((item.prompt.length + (item.expect?.length ?? 0)) / 4), 0),
        tools: { allow: tools.allow ?? [], deny: tools.deny ?? [], requireApproval: tools.requireApproval ?? [] },
        skills: { include: skills.include ?? [], exclude: skills.exclude ?? [], allowedTools: skills.allowedTools ?? [] },
        mcp: { servers: mcp.servers ?? [] },
        plugins: { enabled: config.plugins ?? [] },
        limits: { maxTurns: limits.maxTurns ?? null, maxCostUsd: limits.maxCostUsd ?? null },
        evals: cases,
      }
    },
    'agentPreset.copy': async (payload) => agentPresets.copy(
      String(payload?.from ?? ''),
      String(payload?.agentPreset ?? ''),
      payload?.name === undefined ? undefined : String(payload.name),
    ),
    // P0-3：编辑预设正文 / 名称 / 描述（系统预设只读）。
    'agentPreset.update': async (payload) => agentPresets.update(
      String(payload?.agentPreset ?? ''),
      {
        ...(typeof payload?.name === 'string' ? { name: payload.name } : {}),
        ...(typeof payload?.description === 'string' ? { description: payload.description } : {}),
        ...(typeof payload?.content === 'string' ? { content: payload.content } : {}),
        ...(payload?.config === undefined ? {} : { config: payload.config }),
      },
      typeof payload?.by === 'string' ? payload.by : 'user',
    ),
    'agentPreset.remove': async (payload) => agentPresets.remove(String(payload?.agentPreset ?? '')),
    // P2-4 Agent Studio：发布 / 归档 / 回滚 / 导出 / 导入。
    'agentPreset.publish': async (payload) => {
      const id = String(payload?.agentPreset ?? '')
      // P2-1：发布门禁。没有通过 live eval 的预设不能发布；
      // 回滚走 agentPreset.rollback（直接调用服务），不受此门禁影响。
      if (presetGovernance !== undefined) {
        const gate = presetGovernance.publishGate(id)
        if (!gate.ok) {
          throw new RpcFailure('preset-eval-gate', `预设发布被 eval 门禁拦下：${gate.reason}`, {
            agentPreset: id,
            reason: gate.reason,
            run: gate.run === null ? null : { id: gate.run.id, at: gate.run.at, passRate: gate.run.passRate },
          })
        }
      }
      return agentPresets.publish(id, typeof payload?.by === 'string' ? payload.by : 'user')
    },
    'agentPreset.archive': async (payload) => agentPresets.archive(String(payload?.agentPreset ?? ''), typeof payload?.by === 'string' ? payload.by : 'user'),
    'agentPreset.rollback': async (payload) => agentPresets.rollback(
      String(payload?.agentPreset ?? ''),
      Number(payload?.version ?? 0),
      typeof payload?.by === 'string' ? payload.by : 'user',
    ),
    'agentPreset.export': async (payload) => agentPresets.exportPreset(String(payload?.agentPreset ?? '')),
    'agentPreset.import': async (payload) => agentPresets.importPreset(String(payload?.dsl ?? '')),
    // ---------------------------------------------------------- P2-1 preset governance
    'agentPreset.evalSuites': async () => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      return presetGovernance.listSuites()
    },
    'agentPreset.evalSuiteSave': async (payload) => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      return presetGovernance.saveSuite({
        ...(typeof payload?.id === 'string' ? { id: payload.id } : {}),
        ...(typeof payload?.name === 'string' ? { name: payload.name } : {}),
        ...(Array.isArray(payload?.cases)
          ? {
              cases: payload.cases
                .filter((item: unknown) => item !== null && typeof item === 'object')
                .map((item: Record<string, unknown>) => ({
                  ...(typeof item.id === 'string' ? { id: item.id } : {}),
                  prompt: String(item.prompt ?? ''),
                  ...(typeof item.expect === 'string' ? { expect: item.expect } : {}),
                  ...(Array.isArray(item.tags) ? { tags: item.tags.map((tag: unknown) => String(tag)) } : {}),
                  ...(item.safety === true ? { safety: true } : {}),
                })),
            }
          : {}),
        ...(payload?.thresholds !== null && typeof payload?.thresholds === 'object'
          ? { thresholds: payload.thresholds as Record<string, number> }
          : {}),
      })
    },
    'agentPreset.evalRun': async (payload) => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      return await presetGovernance.runEval(String(payload?.agentPreset ?? ''), {
        ...(typeof payload?.suiteId === 'string' && payload.suiteId.length > 0 ? { suiteId: payload.suiteId } : {}),
        ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
      })
    },
    'agentPreset.evalRuns': async (payload) => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      return presetGovernance.evalRuns(
        typeof payload?.agentPreset === 'string' && payload.agentPreset.length > 0 ? payload.agentPreset : undefined,
        typeof payload?.limit === 'number' ? payload.limit : 20,
      )
    },
    'agentPreset.publishGate': async (payload) => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      return presetGovernance.publishGate(String(payload?.agentPreset ?? ''))
    },
    'agentPreset.canarySet': async (payload) => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      const presetId = String(payload?.presetId ?? payload?.agentPreset ?? '')
      return presetGovernance.setCanary({
        presetId,
        ...(typeof payload?.baselinePresetId === 'string' ? { baselinePresetId: payload.baselinePresetId } : {}),
        percent: Number(payload?.percent ?? 0),
        ...(payload?.enabled === undefined ? {} : { enabled: payload.enabled === true }),
        ...(payload?.autoRollback !== null && typeof payload?.autoRollback === 'object'
          ? { autoRollback: payload.autoRollback as Record<string, number> }
          : {}),
      })
    },
    'agentPreset.canaryStatus': async (payload) => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      return presetGovernance.canaryStatus(
        typeof payload?.presetId === 'string' && payload.presetId.length > 0 ? payload.presetId : undefined,
      )
    },
    'agentPreset.telemetry': async (payload) => {
      if (presetGovernance === undefined) throw new RpcFailure('unavailable', '预设治理服务未就绪')
      return presetGovernance.telemetry(
        typeof payload?.presetId === 'string' && payload.presetId.length > 0 ? payload.presetId : undefined,
        typeof payload?.since === 'number' ? payload.since : undefined,
      )
    },
    // P2-2：提示词库（版本 + 发布 + 回滚 + diff）。
    'promptLibrary.list': async () => promptLibrary.list(),
    'promptLibrary.get': async (payload) => ({ pack: promptLibrary.get(String(payload?.id ?? '')) }),
    'promptLibrary.create': async (payload) => promptLibrary.create({
      name: String(payload?.name ?? ''),
      ...(typeof payload?.description === 'string' ? { description: payload.description } : {}),
      ...(payload?.layers !== null && typeof payload?.layers === 'object' ? { layers: payload.layers as Record<string, string> } : {}),
      ...(typeof payload?.by === 'string' ? { by: payload.by } : {}),
    }),
    'promptLibrary.update': async (payload) => promptLibrary.update(
      String(payload?.id ?? ''),
      (payload?.layers ?? {}) as Record<string, string>,
      typeof payload?.note === 'string' ? payload.note : undefined,
      typeof payload?.by === 'string' ? payload.by : 'user',
    ),
    'promptLibrary.publish': async (payload) => promptLibrary.publish(
      String(payload?.id ?? ''),
      typeof payload?.by === 'string' ? payload.by : 'user',
    ),
    'promptLibrary.archive': async (payload) => promptLibrary.archive(
      String(payload?.id ?? ''),
      typeof payload?.by === 'string' ? payload.by : 'user',
    ),
    'promptLibrary.rollback': async (payload) => promptLibrary.rollback(
      String(payload?.id ?? ''),
      Number(payload?.version ?? 0),
      typeof payload?.by === 'string' ? payload.by : 'user',
    ),
    'promptLibrary.diff': async (payload) => promptLibrary.diff(
      String(payload?.id ?? ''),
      Number(payload?.fromVersion ?? 0),
      Number(payload?.toVersion ?? 0),
    ),
    // P0-2：真正打开预设文档目录；无桌面打开器时返回路径供客户端显示。
    'agentPreset.openDocument': async (payload) =>
      agentPresets.openDocument(String(payload?.agentPreset ?? '')),

    // ---------------------------------------------------------- goals
    'goal.create': async (payload) => goals.create(
      String(payload?.sessionId ?? ''),
      String(payload?.objective ?? ''),
      payload?.maxGoalRounds === undefined ? undefined : Number(payload.maxGoalRounds),
    ),
    'goal.edit': async (payload) => goals.edit(
      String(payload?.sessionId ?? ''),
      refOf(payload?.ref),
      payload?.objective === undefined ? undefined : String(payload.objective),
      payload?.maxGoalRounds === undefined ? undefined : Number(payload.maxGoalRounds),
    ),
    'goal.pause': async (payload) => goals.pause(String(payload?.sessionId ?? ''), refOf(payload?.ref)),
    'goal.resume': async (payload) => goals.resume(String(payload?.sessionId ?? ''), refOf(payload?.ref)),
    'goal.complete': async (payload) => goals.complete(String(payload?.sessionId ?? ''), refOf(payload?.ref)),
    // P1-4：任务 Token 预算。setBudget 提高预算后 budget-limited 自动回 active。
    'goal.setBudget': async (payload) => goals.setBudget(
      String(payload?.sessionId ?? ''),
      refOf(payload?.ref),
      Number(payload?.tokenBudget ?? 0),
    ),
    'goal.addTokens': async (payload) => goals.addTokens(
      String(payload?.sessionId ?? ''),
      refOf(payload?.ref),
      Number(payload?.tokens ?? 0),
    ),
    'goal.clear': async (payload) => goals.clear(String(payload?.sessionId ?? ''), refOf(payload?.ref)),
  })

  // ---------------------------------------------------------- 新域方法模块
  // 并行委派产出的 `server/src/methods/<domain>.ts` 各自导出
  // `register<Domain>Methods(deps)`，在这里按「存在就调用」装载。
  // 后注册的覆盖上面的 stub（registerMethods 是 Map.set），所以真实实现
  // 一旦落盘就自动生效，无需改本文件。
  const domainDeps: Record<string, unknown> = {
    sessions,
    workspace,
    settings,
    credentials,
    llm,
    skills,
    mcp,
    goals,
    memory,
    plans,
    tasks,
    subagents: deps.subagents,
    scheduler: deps.scheduler,
    triggers: deps.triggers,
    tools: deps.tools,
    bots: deps.bots,
    botItems: deps.botItems,
    automations: deps.automations,
    connectors: deps.connectors,
    workers: deps.workers,
    rooms: deps.rooms,
    importer: deps.importer,
    reload: deps.reloadBots,
  }

  for (const module of DOMAIN_METHOD_MODULES) {
    if (module.requires.some((key) => domainDeps[key] === undefined)) {
      console.warn(
        `[wexora-server] 跳过新域方法模块 ${module.key}：缺少服务 ${module.requires.filter((key) => domainDeps[key] === undefined).join(' / ')}`,
      )
      continue
    }
    let mod: any
    try {
      // 非字面量说明符：文件不存在时 TS 不报「找不到模块」，运行时 catch 住。
      mod = await import(module.file)
    } catch {
      console.warn(`[wexora-server] 新域方法模块 ${module.key} 未落盘（${module.file}），对应 RPC 保持兜底`)
      continue
    }
    const register = mod[module.exportName]
    if (typeof register !== 'function') {
      console.warn(`[wexora-server] 新域方法模块 ${module.key} 未导出 ${module.exportName}`)
      continue
    }
    try {
      register(domainDeps)
      console.log(`[wexora-server] 已装载新域方法模块 ${module.key}`)
    } catch (error) {
      console.warn(`[wexora-server] 新域方法模块 ${module.key} 注册失败：`, error)
    }
  }
}

/** 市场连接时生成不重名的本地 MCP 名称（保留字母数字与 ._-）。 */
function uniqueMcpName(base: string, requested: unknown, existing: string[]): string {
  const raw = String(requested ?? base).trim()
  const safe = raw.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  const fallback = safe.length > 0 ? safe : `mcp-${Date.now().toString(36)}`
  const used = new Set(existing.map((name) => name.toLowerCase()))
  if (!used.has(fallback.toLowerCase())) return fallback
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${fallback}-${index}`
    if (!used.has(candidate.toLowerCase())) return candidate
  }
  return `${fallback}-${Date.now().toString(36)}`
}

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string' && item.trim().length > 0) out[key] = item.trim()
  }
  return out
}

/** Bearer 明文令牌只写凭据库，MCP 配置里只留 tokenRef。 */
function materializeAuthInput(raw: unknown, refSeed: string, creds: CredentialsService): McpAuth | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const auth = raw as { type?: unknown; token?: unknown; tokenRef?: unknown }
  if (auth.type !== 'bearer') return undefined
  const token = typeof auth.token === 'string' ? auth.token.trim() : ''
  if (token.length > 0) {
    const ref = `WEXORA_MCP_${createHash('sha1').update(refSeed).digest('hex').slice(0, 12).toUpperCase()}`
    creds.set(ref, token)
    return { type: 'bearer', tokenRef: ref }
  }
  return typeof auth.tokenRef === 'string' && auth.tokenRef.length > 0
    ? { type: 'bearer', tokenRef: auth.tokenRef }
    : undefined
}

/** stdio 市场条目依赖本机运行时（uvx / npx / python 等）；连接前给出可操作提示。 */
function assertStdioCommandAvailable(command: string): void {
  const trimmed = command.trim()
  if (trimmed.length === 0) {
    throw new RpcFailure('bad-request', '该市场条目缺少启动命令，请点「配置」手动填写', { issues: ['missing command'] })
  }
  if (path.isAbsolute(trimmed)) {
    if (fs.existsSync(trimmed)) return
    throw new RpcFailure('bad-request', `启动命令不存在：${trimmed}，请点「配置」修改`, { issues: ['command not found'] })
  }
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((item) => item.toLowerCase())
    : ['']
  const candidates = process.platform === 'win32' && path.extname(trimmed).length === 0
    ? exts.map((ext) => `${trimmed}${ext}`)
    : [trimmed]
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir.length === 0) continue
    for (const candidate of candidates) {
      try {
        fs.accessSync(path.join(dir, candidate), fs.constants.X_OK)
        return
      } catch {
        /* 继续找下一个路径 */
      }
    }
  }
  throw new RpcFailure(
    'bad-request',
    `本机 PATH 中未找到「${trimmed}」。请安装对应运行时（如 uv / Node.js / Python）后重启 Wexora，或点「配置」改用可用的启动命令 / HTTP 地址。`,
    { issues: ['command not found'], command: trimmed },
  )
}

/** 内置技能 → 可落盘的 SKILL.md（frontmatter + 正文）。 */
function buildSkillMarkdown(
  name: string,
  description: string,
  instruction: string,
  options: { allowedTools?: string[]; category?: string; tags?: string[]; version?: string },
): string {
  const lines = ['---', `name: ${name}`]
  if (description.length > 0) lines.push(`description: ${description}`)
  if ((options.allowedTools ?? []).length > 0) lines.push(`allowed-tools: [${(options.allowedTools ?? []).join(', ')}]`)
  if ((options.category ?? '').length > 0) lines.push(`category: ${options.category}`)
  if ((options.tags ?? []).length > 0) lines.push(`tags: [${(options.tags ?? []).join(', ')}]`)
  if ((options.version ?? '').length > 0) lines.push(`version: ${options.version}`)
  lines.push('---', '', instruction)
  return lines.join('\n')
}

/** 改写 SKILL.md frontmatter 的 name（市场安装时用户改了安装名）。 */
function renameSkillMarkdown(markdown: string, name: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (match === null) {
    return `---\nname: ${name}\n---\n\n${markdown}`
  }
  const body = match[1] ?? ''
  const next = /^name:/mu.test(body) ? body.replace(/^name:.*$/mu, `name: ${name}`) : `name: ${name}\n${body}`
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---/u, `---\n${next}\n---`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 从 payload 里取字符串数组（`skillDir.import*` 用）。 */
function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

/** 从 payload 里取 goal ref（{id, revision}）。 */
function refOf(value: unknown): { id: string; revision: number } {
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

// ---------------------------------------------------------------- 目录工具
interface DirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

function listDirectory(target: unknown): { path: string; home: string; crumbs: DirectoryEntry[]; entries: DirectoryEntry[]; truncated: boolean } {
  const home = os.homedir()
  const base = typeof target === 'string' && target.length > 0 ? target : home
  const entries: DirectoryEntry[] = []
  try {
    for (const name of fs.readdirSync(base)) {
      const full = path.join(base, name)
      try {
        fs.statSync(full)
      } catch {
        continue
      }
      entries.push({ name, path: full, hidden: name.startsWith('.') })
    }
  } catch {
    /* 目录不可读时返回空列表 */
  }
  const crumbs = breadcrumbs(base, home)
  return { path: base, home, crumbs, entries, truncated: false }
}

function breadcrumbs(base: string, home: string): DirectoryEntry[] {
  const parts = base === home ? [] : base.slice(home.length + 1).split(path.sep)
  const crumbs: DirectoryEntry[] = [{ name: home, path: home, hidden: false }]
  let current = home
  for (const part of parts) {
    if (part.length === 0) continue
    current = path.join(current, part)
    crumbs.push({ name: part, path: current, hidden: part.startsWith('.') })
  }
  return crumbs
}

/** host.createDirectory：path 是父目录，name 是单个路径段名。 */
function createDirectory(target: unknown, name: unknown): { path: string } {
  if (typeof target !== 'string' || target.length === 0) {
    throw new RpcFailure('bad-request', 'path is required', { issues: ['path is required'] })
  }
  if (typeof name !== 'string' || name.trim().length === 0 || name === '.' || name === '..' || /[/\\]/.test(name)) {
    throw new RpcFailure('bad-request', 'name must be a single non-blank path segment', { issues: ['name must be a single non-blank path segment'] })
  }
  const full = path.join(target, name)
  fs.mkdirSync(full, { recursive: true })
  return { path: full }
}

// ---------------------------------------------------------------- 文件预览读取
/** 单次文本读取上限（1 MiB），足够长文件分页。 */
const FILE_READ_MAX = 1024 * 1024
/** 单次字节读取上限（32 MiB），超过请让 Host 转换后再预览。 */
const FILE_BYTES_MAX = 32 * 1024 * 1024
/** 常见预览后缀 → MIME（浏览器原生渲染用）。 */
const FILE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml',
  pdf: 'application/pdf', html: 'text/html', htm: 'text/html',
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', json: 'application/json',
  js: 'text/javascript', mjs: 'text/javascript', ts: 'text/typescript', css: 'text/css',
  xml: 'application/xml', csv: 'text/csv', tsv: 'text/tab-separated-values', yml: 'text/yaml', yaml: 'text/yaml',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function fileMime(absolute: string): string {
  const ext = path.extname(absolute).slice(1).toLowerCase()
  return FILE_MIME[ext] ?? 'application/octet-stream'
}

/** 取会话 cwd（预览器解析相对路径用）。 */
function fileCwd(service: { cwdOf(id: string): string | undefined }, sessionId: unknown): string {
  const id = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : ''
  return (id.length > 0 ? service.cwdOf(id) : '') ?? ''
}

/** 把「cwd + 路径」解析成绝对路径；相对路径按 cwd 解析。 */
function resolveSessionFile(cwd: string, target: unknown): { absolute: string; cwd: string } {
  const raw = typeof target === 'string' ? target.trim() : ''
  if (raw.length === 0) throw new RpcFailure('bad-request', 'path is required', { issues: ['path is required'] })
  const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd.length > 0 ? cwd : process.cwd(), raw)
  return { absolute, cwd }
}

function workspaceFileStat(cwd: string, target: unknown): Record<string, unknown> {
  const { absolute } = resolveSessionFile(cwd, target)
  let info: fs.Stats
  try {
    info = fs.statSync(absolute)
  } catch {
    throw new RpcFailure('workspace-file-not-found', `file not found: ${absolute}`, { path: absolute })
  }
  return {
    name: path.basename(absolute),
    path: absolute,
    size: info.size,
    mtime: info.mtime.toISOString(),
    isDirectory: info.isDirectory(),
    mime: info.isFile() ? fileMime(absolute) : '',
  }
}

/** 列目录（右侧面板「工作区文件」页用）。目录不存在回空列表，不报错。 */
/** 兼容 dsh-api-gateway 的 `{ args: { request } }` wire 对象、位置数组与直接对象。 */
function feedbackRemoteRequest(payload: any): Record<string, unknown> {
  const args = payload?.args
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const req = (args as Record<string, unknown>).request
    if (req !== null && typeof req === 'object') return req as Record<string, unknown>
  }
  if (Array.isArray(args) && args[0] !== null && typeof args[0] === 'object') {
    return args[0] as Record<string, unknown>
  }
  if (payload?.request !== null && typeof payload?.request === 'object') {
    return payload.request as Record<string, unknown>
  }
  return (payload ?? {}) as Record<string, unknown>
}

function workspaceFileTree(cwd: string, target: unknown): Record<string, unknown> {
  const { absolute } = resolveSessionFile(cwd, target)
  const root = path.resolve(absolute)
  const entries: Array<{ name: string; path: string; isDirectory: boolean; size: number; depth: number }> = []
  const skip = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.venv'])
  const walk = (current: string, depth: number): void => {
    if (entries.length >= 1_000 || depth > 12) return
    let names: string[]
    try {
      names = fs.readdirSync(current)
    } catch {
      return
    }
    names.sort((a, b) => a.localeCompare(b))
    for (const name of names) {
      if (name.startsWith('.') || skip.has(name)) continue
      const full = path.join(current, name)
      let info: fs.Stats
      try {
        info = fs.statSync(full)
      } catch {
        continue
      }
      entries.push({ name, path: full, isDirectory: info.isDirectory(), size: info.size, depth })
      if (info.isDirectory()) walk(full, depth + 1)
      if (entries.length >= 1_000) return
    }
  }
  walk(root, 0)
  return { path: root, entries, truncated: entries.length >= 1_000 }
}

function workspaceFileList(cwd: string, target: unknown): Record<string, unknown> {
  const { absolute } = resolveSessionFile(cwd, target)
  let stat: fs.Stats
  try {
    stat = fs.statSync(absolute)
  } catch {
    return { path: absolute, entries: [] }
  }
  if (!stat.isDirectory()) return { path: absolute, entries: [] }
  let names: string[] = []
  try {
    names = fs.readdirSync(absolute)
  } catch {
    names = []
  }
  const entries = names
    .filter((name) => !name.startsWith('.'))
    .map((name) => {
      const full = path.join(absolute, name)
      let info: fs.Stats
      try {
        info = fs.statSync(full)
      } catch {
        return { name, path: full, isDirectory: false, size: 0 }
      }
      return { name, path: full, isDirectory: info.isDirectory(), size: info.size }
    })
    .sort((left, right) => {
      if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1
      return left.name.localeCompare(right.name)
    })
  return { path: absolute, entries }
}

function workspaceFileRead(cwd: string, target: unknown, offset: number | undefined, limit: number | undefined): Record<string, unknown> {
  const { absolute } = resolveSessionFile(cwd, target)
  let info: fs.Stats
  try {
    info = fs.statSync(absolute)
  } catch {
    throw new RpcFailure('workspace-file-not-found', `file not found: ${absolute}`, { path: absolute })
  }
  if (info.isDirectory()) throw new RpcFailure('workspace-file-is-directory', `path is a directory: ${absolute}`, { path: absolute })
  const start = typeof offset === 'number' && Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0
  const pageSize = Math.min(
    typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 64 * 1024,
    FILE_READ_MAX,
  )
  const end = Math.min(info.size, start + pageSize)
  const buffer = Buffer.alloc(Math.max(0, end - start))
  if (buffer.length > 0) {
    const fd = fs.openSync(absolute, 'r')
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start)
    } finally {
      fs.closeSync(fd)
    }
  }
  return { path: absolute, text: buffer.toString('utf8'), size: info.size, offset: start, nextOffset: end, eof: end >= info.size, mime: fileMime(absolute) }
}

function workspaceFileReadBytes(cwd: string, target: unknown): Record<string, unknown> {
  const { absolute } = resolveSessionFile(cwd, target)
  let info: fs.Stats
  try {
    info = fs.statSync(absolute)
  } catch {
    throw new RpcFailure('workspace-file-not-found', `file not found: ${absolute}`, { path: absolute })
  }
  if (info.isDirectory()) throw new RpcFailure('workspace-file-is-directory', `path is a directory: ${absolute}`, { path: absolute })
  if (info.size > FILE_BYTES_MAX) throw new RpcFailure('workspace-file-too-large', `file too large: ${absolute}`, { path: absolute, size: info.size, max: FILE_BYTES_MAX })
  const data = fs.readFileSync(absolute)
  return { path: absolute, base64: data.toString('base64'), size: info.size, mime: fileMime(absolute) }
}