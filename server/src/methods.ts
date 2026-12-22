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
import type { WorkspaceService } from './services/workspace.js'
import type { AgentPresetService } from './services/agent-presets.js'
import type { GoalService } from './services/goals.js'
import type { SkillService } from './services/skills.js'
import { deleteSkill, importSkillDirectory, importSkillZip, readSkill, skillsDirectory } from './services/skillDir.js'
import type { McpService } from './services/mcp.js'
import type { JobService } from './services/jobs.js'
import type { WorkflowService } from './services/workflows.js'
import { registerMethods } from './rpc/router.js'
import { RpcFailure } from './rpc/protocol.js'
import { questionService } from './services/questions.js'
import { auditLog } from './services/audit.js'
import { BackupService } from './services/backup.js'
import type { SchedulerService } from './services/scheduler.js'
import type { TriggerService, TriggerType } from './services/triggers.js'
import { findWorkflowTemplate, listWorkflowTemplates } from './services/workflowTemplates.js'
import { findSkillMarketEntry, listSkillMarket } from './services/skillMarket.js'
import { unifiedDiff } from './utils/diff.js'
import { listUsage, usageSummary } from './services/usage.js'
import { metricsSnapshot } from './services/metrics.js'
import { listEvalCases, runEval, saveEvalCases } from './services/eval.js'
import { feedbackStats, listFeedback, recordFeedback } from './services/feedback.js'
import { runModelCompare } from './services/modelCompare.js'
import { exportCrashes, listCrashes } from './services/crash.js'
import { listTelemetry, recordTelemetry, setTelemetryEnabled, telemetryEnabled } from './services/telemetry.js'
import { chat } from './llm/executor.js'
import { openBrowser } from './services/browser.js'
import { runWithAccessModeSession, grantApproval } from './services/toolPermissions.js'
import { runWithToolRoot } from './tools/registry.js'
import {
  DEFAULT_SESSION_ACCESS_MODE,
  getSessionAccessMode,
  normalizeSessionAccessMode,
  setSessionAccessMode,
} from './services/toolPermissions.js'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

export const HOST_VERSION = '0.1.0'

let backupServiceInstance: BackupService | undefined

/** 延迟构造：避免模块加载时就创建 backups 目录（测试 / 精简装配用）。 */
function backupService(): BackupService {
  backupServiceInstance ??= new BackupService()
  return backupServiceInstance
}

/** 评估 / 模型对比用的单次 LLM 调用。 */
async function runModel(
  llm: LlmService,
  provider: string,
  model: string,
  prompt: string,
): Promise<{ text: string; tokens?: number }> {
  const route = llm.resolveRoute(provider)
  const reply = await chat({
    provider,
    model,
    messages: [{ role: 'user', content: prompt }],
    route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey },
  })
  const usage = reply.usage as Record<string, unknown> | undefined
  const tokens = typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : undefined
  return { text: reply.text, ...(tokens === undefined ? {} : { tokens }) }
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
  /** 工具注册中心（`tools` / `toolPermission` 两个 RPC 域的读 / 写面）。 */
  tools?: unknown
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
  // goal 读面 + plan / task / approval：一个模块注册三组。
  {
    key: 'agentExtras',
    file: './methods/agentExtras.js',
    exportName: 'registerAgentExtrasMethods',
    requires: ['goals', 'plans', 'tasks'],
  },
  // tool / toolPermission：工具清单、启用停用与权限档位（读面 + 写面）。
  { key: 'tools', file: './methods/tools.js', exportName: 'registerToolMethods', requires: ['tools'] },
]

export async function registerAllMethods(deps: {
  settings: SettingsService
  credentials: CredentialsService
  llm: LlmService
  sessions: SessionService
  workspace: WorkspaceService
  agentPresets: AgentPresetService
  goals: GoalService
  skills: SkillService
  mcp: McpService
  jobs: JobService
  workflows: WorkflowService
} & AgentDomainServices): Promise<void> {
  const {
    settings,
    credentials,
    llm,
    sessions,
    workspace,
    agentPresets,
    goals,
    skills,
    mcp,
    jobs,
    workflows,
    plans,
    tasks,
    memory,
    scheduler,
    triggers,
  } = deps

  registerMethods({
    // ---------------------------------------------------------- host
    'host.describe': async () => ({
      version: HOST_VERSION,
      cwd: process.cwd(),
      attachedSessions: 0,
      home: os.homedir(),
      canOpenPath: true,
    }),
    'host.pickDirectory': async () => ({ path: null }),
    'host.listDirectory': async (payload) => listDirectory(payload?.path),
    'host.createDirectory': async (payload) => createDirectory(payload?.path, payload?.name),
    'host.openPath': async () => ({ opened: true }),

    // ---------------------------------------------------------- audit
    // 安全相关动作的追加式审计（审批 / 权限 / 凭据 / 插件 / MCP）。
    // 只读；导出走 JSONL 原文，方便接 SIEM 或人工 grep。
    'audit.list': async (payload) => {
      const limit = typeof payload?.limit === 'number' ? Math.max(1, Math.min(2000, payload.limit)) : 200
      const type = typeof payload?.type === 'string' ? payload.type : undefined
      return { entries: auditLog.list(limit, type) }
    },
    'audit.export': async () => ({ text: auditLog.export() }),
    'audit.summary': async () => auditLog.summary(),

    // ---------------------------------------------------------- 可观测性 / 评估
    'usage.list': async (payload) => listUsage({
      ...(typeof payload?.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
      ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
    }),
    'usage.summary': async () => usageSummary(),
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
      return runModelCompare({
        prompt,
        models: models
          .filter((item: unknown) => item !== null && typeof item === 'object')
          .map((item: unknown) => {
            const record = item as Record<string, unknown>
            return { provider: String(record.provider ?? ''), model: String(record.model ?? '') }
          }),
        runner: (provider, model, text) => runModel(llm, provider, model, text),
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
    'host.updateInfo': async () => ({
      version: HOST_VERSION,
      channel: 'stable',
      updateAvailable: null,
      note: '更新通道与自动更新待接入；当前版本号来自 HOST_VERSION。',
    }),

    // ---------------------------------------------------------- backup
    // 备份 / 恢复数据目录（配置、凭据、会话、技能、MCP、工作流、记忆…）。
    // 恢复前会自动打一份「恢复前」快照；插件目录默认不备份。
    'backup.create': async (payload) => backupService().create({
      ...(typeof payload?.label === 'string' ? { label: payload.label } : {}),
      ...(payload?.includePlugins === true ? { includePlugins: true } : {}),
    }),
    'backup.list': async () => backupService().list(),
    'backup.restore': async (payload) => {
      const id = String(payload?.id ?? '')
      if (id.trim().length === 0) {
        throw new RpcFailure('bad-request', 'id is required', { issues: ['id is required'] })
      }
      return backupService().restore(id.trim(), {
        ...(payload?.includePlugins === true ? { includePlugins: true } : {}),
      })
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
      if (!/^https?:\/\//i.test(url)) {
        throw new RpcFailure('bad-request', 'url must start with http:// or https://', {
          issues: ['url must start with http:// or https://'],
        })
      }
      const result = openBrowser(url)
      if (!result.ok) {
        throw new RpcFailure('browser-open-failed', result.error ?? '打开浏览器失败', {
          issues: [result.error ?? '打开浏览器失败'],
        })
      }
      return { ok: true, url }
    },

    // ---------------------------------------------------------- session
    'session.list': async (payload) => sessions.list(payload),
    'session.search': async (payload) => sessions.search(String(payload?.query ?? '')),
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
      const agentPreset =
        typeof input.agentPreset === 'string' && input.agentPreset.length > 0
          ? input.agentPreset
          : onboarding.defaultAgentPreset
      const createPayload: {
        workspaceId?: string
        cwd?: string
        sessionId?: string
        agentPreset?: string
      } = {}
      if (typeof input.cwd === 'string') createPayload.cwd = input.cwd
      if (typeof input.sessionId === 'string') createPayload.sessionId = input.sessionId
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
    }),
    'session.models': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const catalog = llm.models()
      const current = sessions.currentSelection(sessionId)
      // 未选择模型时给 null（框架的「未选择」态），不能给 undefined（会被序列化丢掉）。
      const routable = current !== undefined && catalog.groups.some((group) => group.id === current.provider)
      return { current: current ?? null, routable, groups: catalog.groups, failures: catalog.failures }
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
    'session.export': async (payload) => {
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
    'session.editMessage': async (payload) =>
      sessions.editMessage(String(payload?.sessionId ?? ''), String(payload?.content ?? '')),
    'session.rollbackToMessage': async (payload) =>
      sessions.rollbackToMessage(String(payload?.sessionId ?? ''), Number(payload?.seq ?? 0)),
    'session.fork': async (payload) => sessions.fork(String(payload?.sessionId ?? '')),
    // ---------------------------------------------------------- session 访问模式
    // composer 的三档访问模式（仅可查看 / 工作区内修改 / 完全权限）。
    // 读面走 toolPermissions 的会话级 Map；写面同时落 settings 命名空间
    // `session-access-mode`（启动时由 index.ts 恢复回 Map）。
    'session.accessMode.get': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      return { mode: getSessionAccessMode(sessionId), defaultMode: DEFAULT_SESSION_ACCESS_MODE }
    },
    'session.accessMode.set': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      if (sessionId.length === 0) {
        throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
      }
      const mode = normalizeSessionAccessMode(payload?.mode)
      if (mode === undefined) {
        throw new RpcFailure('bad-request', 'mode must be one of read-only | workspace-write | danger-full-access', {
          issues: ['mode must be one of read-only | workspace-write | danger-full-access'],
        })
      }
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
    'session.prompt': async (payload) => sessions.prompt(String(payload?.sessionId ?? ''), payload ?? {}),
    'session.state': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      return { state: sessions.stateOf(sessionId), running: sessions.list().items.find((item) => item.sessionId === sessionId)?.running === true }
    },
    'session.resume': async (payload) => sessions.resume(String(payload?.sessionId ?? '')),
    'session.checkpoint': async (payload) => sessions.checkpoint(String(payload?.sessionId ?? '')),
    'session.rollback': async (payload) =>
      sessions.rollback(String(payload?.sessionId ?? ''), String(payload?.checkpointId ?? '')),
    'session.attachment': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const data = typeof payload?.data === 'string' ? payload.data : ''
      const name = typeof payload?.name === 'string' ? payload.name : undefined
      const mimeType = typeof payload?.mimeType === 'string' ? payload.mimeType : undefined
      return sessions.attachment(sessionId, { data, ...(name === undefined ? {} : { name }), ...(mimeType === undefined ? {} : { mimeType }) })
    },
    'session.updateQueue': async () => ({ accepted: true }),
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
    'skillMarket.list': async () => ({ entries: listSkillMarket() }),
    'skillMarket.install': async (payload) => {
      const entry = findSkillMarketEntry(String(payload?.id ?? ''))
      if (entry === undefined) {
        throw new RpcFailure('bad-request', `skill not found: ${String(payload?.id ?? '')}`, {
          issues: ['skill not found'],
        })
      }
      const skill = skills.create({
        name: entry.name,
        description: entry.description,
        instruction: entry.instruction,
        allowed_tools: entry.allowed_tools,
        category: entry.category,
        tags: entry.tags,
      })
      return { skill }
    },
    'skill.rescan': async (payload) => {
      const workspace = payload?.workspace === undefined ? undefined : String(payload.workspace)
      return skills.rescan(workspace)
    },
    'skill.create': async (payload) => skills.create(payload ?? {}),
    'skill.update': async (payload) => skills.update(String(payload?.id ?? ''), payload?.patch ?? {}),
    'skill.remove': async (payload) => skills.remove(String(payload?.id ?? '')),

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
    'mcp.list': async () => ({ servers: mcp.list() }),
    'mcp.get': async (payload) => mcp.get(String(payload?.id ?? '')),
    'mcp.create': async (payload) => mcp.create(payload ?? {}),
    'mcp.update': async (payload) => mcp.update(String(payload?.id ?? ''), payload?.patch ?? {}),
    'mcp.remove': async (payload) => mcp.remove(String(payload?.id ?? '')),
    'mcp.test': async (payload) => mcp.test(String(payload?.id ?? '')),
    'mcp.refresh': async (payload) => mcp.refresh(String(payload?.id ?? '')),
    'mcp.searchTools': async (payload) => ({
      tools: mcp.searchTools(String(payload?.query ?? '')),
    }),
    'mcp.resources': async (payload) => mcp.resources(String(payload?.id ?? '')),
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

    // ---------------------------------------------------------- jobs（Wexora 扩展）
    'job.list': async (payload) => jobs.list(Boolean(payload?.includeFinished ?? payload?.include_finished)),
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
    'workflow.run': async (payload) => workflows.run(
      String(payload?.id ?? ''),
      isRecord(payload?.inputs) ? (payload.inputs as Record<string, unknown>) : {},
      payload?.sessionId === undefined ? '' : String(payload.sessionId),
    ),
    'workflow.runs': async (payload) => workflows.listRuns(payload?.id === undefined ? undefined : String(payload.id)),
    'workflow.runGet': async (payload) => workflows.getRun(String(payload?.runId ?? '')),
    'workflow.resume': async (payload) => workflows.resume(String(payload?.runId ?? '')),
    'workflow.history': async (payload) => workflows.history(String(payload?.id ?? '')),
    'workflow.rollback': async (payload) =>
      workflows.rollback(String(payload?.id ?? ''), String(payload?.version ?? '')),
    'workflow.runEvents': async (payload) => workflows.events(String(payload?.runId ?? '')),

    // ---------------------------------------------------------- 定时调度
    'schedule.list': async () => (scheduler as SchedulerService).list(),
    'schedule.create': async (payload) =>
      (scheduler as SchedulerService).create({
        name: String(payload?.name ?? ''),
        workflowId: String(payload?.workflowId ?? ''),
        intervalMs: Number(payload?.intervalMs ?? 0),
        ...(payload?.enabled === undefined ? {} : { enabled: payload.enabled === true }),
      }),
    'schedule.remove': async (payload) => ({ removed: (scheduler as SchedulerService).remove(String(payload?.id ?? '')) }),
    'schedule.setEnabled': async (payload) => ({
      schedule: (scheduler as SchedulerService).setEnabled(String(payload?.id ?? ''), payload?.enabled === true),
    }),
    'schedule.runNow': async (payload) => (scheduler as SchedulerService).runNow(String(payload?.id ?? '')),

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
    'agentPreset.list': async () => agentPresets.list(),
    'agentPreset.select': async (payload) => {
      const sessionId = String(payload?.sessionId ?? '')
      const selected = agentPresets.select(sessionId, String(payload?.agentPreset ?? ''))
      // agentPresets.select 只校验存在性；真正让会话用上预设的是这里落库，
      // 否则 sessions.agentPresetOf 读到的仍是创建时的旧值。
      sessions.setAgentPreset(sessionId, selected.agentPreset)
      return selected
    },
    'agentPreset.read': async (payload) => agentPresets.read(String(payload?.agentPreset ?? '')),
    'agentPreset.copy': async (payload) => agentPresets.copy(
      String(payload?.from ?? ''),
      String(payload?.agentPreset ?? ''),
      payload?.name === undefined ? undefined : String(payload.name),
    ),
    'agentPreset.remove': async (payload) => agentPresets.remove(String(payload?.agentPreset ?? '')),
    'agentPreset.openDocument': async () => ({ opened: true }),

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
    goals,
    memory,
    plans,
    tasks,
    subagents: deps.subagents,
    scheduler: deps.scheduler,
    triggers: deps.triggers,
    tools: deps.tools,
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