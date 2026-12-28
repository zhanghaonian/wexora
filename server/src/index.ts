/**
 * Wexora 本地后端入口。
 *
 * 装配 settings / credentials / llm / workspace / session / agentPreset /
 * skill / mcp / jobs / workflow，注册 RPC 方法，启动 HTTP 服务。
 *
 * 环境变量：
 *   WEXORA_SERVER_PORT     端口（默认 8000）
 *   WEXORA_SERVER_HOST     监听地址（默认 127.0.0.1）
 *   WEXORA_SERVER_DATA     数据目录（默认 server/data 或 ~/.wexora-server/data）
 */
import fs from 'node:fs'
import path from 'node:path'
import { createServer } from './server.js'
import { cleanupStaleTmp } from './utils/atomic-write.js'
import { dataDir } from './store/paths.js'
import { SettingsService } from './services/settings.js'
import { CredentialsService } from './services/credentials.js'
import { LlmService } from './services/llm.js'
import { WorkspaceService } from './services/workspace.js'
import { SessionService, setMaxParallelToolsProvider, type LlmExecutor, type SessionEnhancements, type SessionTitleGenerator } from './services/sessions.js'
import { parseModelRoute, resolveSubagentModel, resolveThinkingBudgetFromRouting, type ModelRoutingConfig } from './services/modelRouting.js'
import { AgentPresetService, resolveDefaultAgentPreset } from './services/agent-presets.js'
import { PresetGovernanceService } from './services/presetGovernance.js'
import { createPresetEvalRunner } from './services/presetEvalRunner.js'
import type { AgentPresetConfig } from './services/agentPresetSchema.js'
import { GoalService, setGoalSessionEventSink } from './services/goals.js'
import { SkillService } from './services/skills.js'
import { McpService } from './services/mcp.js'
import { SubagentService } from './services/subagents.js'
import { customToolDefinitions, setCustomToolCredentials, setCustomToolRegistrySync } from './services/customTools.js'
import { setBackupCredentialRestorer, setBackupMcpReloader } from './services/backup.js'
import { runOrchestration } from './services/orchestrator.js'
import { SchedulerService } from './services/scheduler.js'
import { TriggerService } from './services/triggers.js'
import { writeDocx, writeCsv, writePptx, writeXlsx, PPTX_THEMES, type PptxSlide, type PptxPreset, type XlsxSheet, chartSvg, writeSvg, appendIcs, writeEml } from './services/officeWrite.js'
import { runNotebook } from './services/notebook.js'
import { runOcr } from './services/ocr.js'
import * as gitService from './services/git.js'
import * as worktreeService from './services/worktree.js'
import * as ptyService from './services/pty.js'
import * as notebooks from './services/notebooks.js'
import * as codeIndex from './services/codeIndex.js'
import { findAgentFile } from './services/agentFiles.js'
import { runRemoteTask } from './services/remoteAgents.js'
import { readClipboard, writeClipboard } from './services/clipboard.js'
import { captureScreen } from './services/screenshot.js'
import { openBrowser } from './services/browser.js'
import { sendImWebhook } from './services/im.js'
import { installCrashHandlers } from './services/crash.js'
import { mouseClick, typeText, pressKey } from './services/computer.js'
import { parseCsv, evaluateSheet, sheetToCsv } from './services/sheet.js'
import { speak } from './services/tts.js'
import { withBrowser, closeBrowser } from './services/browserCdp.js'
import { listWindows, clickWindow } from './services/windows.js'
import { recordScreen } from './services/screenshot.js'
import { generateImage } from './services/imageGen.js'
import { registerEnhancedCapabilityTools } from './tools/capabilityTools.js'
import { openTunnel, closeTunnel, listTunnels } from './services/tunnel.js'
import { findSubagentTemplate, type SubagentTemplate } from './services/subagentTemplates.js'
import { intersectCapabilities, isNarrowed, type SubagentCapabilities } from './services/subagentCaps.js'
import { clearSessionNetworkPolicy, setSessionNetworkPolicy } from './services/networkPolicy.js'
import { JobService } from './services/jobs.js'
import { WorkflowService } from './services/workflows.js'
import { ToolRegistry, mcpToolPrefix, runWithToolRoot, runWithWriteScope } from './tools/registry.js'
import { registerSubagentModelTools } from './tools/subagentTools.js'
import { runWithObservationSession } from './services/fsObservation.js'
import {
  DEFAULT_SESSION_ACCESS_MODE,
  checkExecutionGate,
  currentToolSession,
  currentToolSignal,
  getAgentDepth,
  getSessionAccessMode,
  grantApproval,
  isApproved,
  matchesToolPattern,
  restoreSessionAccessModes,
  runWithAccessModeSession,
  runWithToolSignal,
  setJsonMode,
  setPlanMode,
  setSessionAccessMode,
  sessionSandboxOverride,
  setSessionSandbox,
} from './services/toolPermissions.js'
import {
  closeShellSession,
  createShellSession,
  getShellSession,
} from './services/terminal.js'
import { setConfiguredTier } from './services/trustPolicy.js'
import { TaskCenter, type TaskEntry } from './services/taskCenter.js'
import { PromptLibrary } from './services/promptLibrary.js'
import { startupProfiler } from './services/startupProfile.js'
import { Updater } from './services/updater.js'
import { ResourceRegistry } from './services/resourceRegistry.js'
import { filterTools } from './services/memory.js'
import { runLlmMemoryExtraction } from './services/memory-extract-llm.js'
import { setHooksGlobalEnabledProvider } from './services/hooks.js'
import { setPlanSessionEventSink, type PlanItemStatus , listAllProposals } from './services/plans.js'
import {
  activatePlanExecutionMode,
  bindPlanReviewQuestion,
  checkPlanStepwiseToolGate,
  clearPlanExecutionMode,
  consumePlanReviewMeta,
  ensureGoalForPlan,
  formatPlanMarkdown,
  recordPlanStepCompleted,
  resetPlanStepTurn,
  shouldYieldPlanTurn,
} from './services/planReviewStore.js'
import { TODO_TOOL, setTodoSessionEventSink, runWithTodoSession, todoService } from './services/todos.js'
import { QUESTION_TOOL, runWithQuestionSession, questionService } from './services/questions.js'
import { HOST_VERSION, registerAllMethods } from './methods.js'
import { SbomService } from './services/sbom.js'
import { AdvisorySyncService } from './services/advisorySync.js'
import { assertTenantId, tenantInfo } from './services/tenant.js'
import { BotService } from './services/bots.js'
import { BotItemService } from './services/botItems.js'
import { BotAutomationService } from './services/botAutomations.js'
import { BotConnectorService } from './services/botConnectors.js'
import { BotWorkerService } from './services/botWorkers.js'
import { BotRoomService } from './services/botRooms.js'
import { BotImportService } from './services/botImport.js'
import { createBotWorktree, removeWorktree } from './services/worktree.js'
import { canAsk as botCanAsk } from './services/botAccess.js'
import { BOT_TOOL_NAMES, botToolDefinitions } from './tools/botTools.js'
import { eventBus } from './services/events.js'
import { auditLog } from './services/audit.js'
// L-9：非主对话的 LLM 调用统一在这里落账（此前只有 sessions.ts 的 chat 路径记账）。
import { recordLlmCall } from './services/usage.js'
import { compileSchema, objectNode } from './settings/schema.js'
import type { ClientResponse } from './rpc/protocol.js'
import { chat, chatStream, type LlmChunk } from './llm/executor.js'

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim().length === 0) return fallback
  const value = Number(raw)
  return Number.isFinite(value) ? value : fallback
}

/**
 * 新域服务的候选模块。
 *
 * 这些服务由并行委派产出，文件可能尚未落盘。这里按「可选模块」装载：
 * 找不到就跳过，对应 RPC 退回 `unavailable`，后端照常启动 —— 接线路径先跑通，
 * 不必等并行委派。落盘后无需改这里（文件名 / 类名命中任一候选即启用）。
 *
 * 注意：`SubagentService` 不在这里 —— 它由 `methods/subagents.ts` 的
 * `registerSubagentMethods({ sessions })` 内部构造（复用 SessionService 的
 * executor / 技能注入 / 工具面）。
 *
 * 候选按可能性排序；`files` 相对 `dist/index.js` 解析。
 */
const OPTIONAL_SERVICE_MODULES = {
  plans: {
    files: ['./services/plans.js', './services/plan.js'],
    classNames: ['PlanService', 'PlansService'],
  },
  tasks: {
    files: ['./services/tasks.js', './services/task.js'],
    classNames: ['TaskService', 'TasksService'],
  },
  memory: {
    files: ['./services/memory.js'],
    classNames: ['MemoryService'],
  },
} as const

type OptionalServiceKey = keyof typeof OPTIONAL_SERVICE_MODULES

/**
 * 装载可选服务类。
 *
 * 用非字面量说明符动态 import：文件不存在时 TS 不报「找不到模块」，
 * 运行时 catch 住即可。返回 `key -> 类 | undefined`。
 */
async function loadOptionalServiceCtors(): Promise<Partial<Record<OptionalServiceKey, any>>> {
  const entries = await Promise.all(
    (Object.keys(OPTIONAL_SERVICE_MODULES) as OptionalServiceKey[]).map(async (key) => {
      const spec = OPTIONAL_SERVICE_MODULES[key]
      for (const file of spec.files) {
        let mod: any
        try {
          mod = await import(file)
        } catch {
          continue
        }
        for (const className of spec.classNames) {
          const ctor = mod[className]
          if (typeof ctor === 'function') return [key, ctor] as const
        }
        if (typeof mod.default === 'function') return [key, mod.default] as const
      }
      console.warn(
        `[wexora-server] 可选服务 ${key} 未装载（已尝试：${spec.files.join(' / ')}）—— 对应 RPC 退回 unavailable`,
      )
      return [key, undefined] as const
    }),
  )
  return Object.fromEntries(entries)
}

/**
 * 子智能体嵌套深度上限（P1-9）。
 *
 * 默认 2；`WEXORA_SUBAGENT_MAX_DEPTH` 调到 1–4。超过上限时 `task` 工具
 * 降级为「在当前层直接完成」而不是直接失败。
 */
let subagentSettingsRef: { value<T = unknown>(ns: string): T } | undefined

function subagentMaxDepth(): number {
  // C-10：优先热读 settings `agent-subagents.maxDepth`（1–4），回落环境变量默认。
  const live = subagentSettingsRef?.value<{ maxDepth?: unknown }>('agent-subagents')?.maxDepth
  if (typeof live === 'number' && Number.isFinite(live) && live >= 1) return Math.min(4, Math.floor(live))
  const raw = Number(process.env.WEXORA_SUBAGENT_MAX_DEPTH)
  if (!Number.isFinite(raw) || raw < 1) return 2
  return Math.min(4, Math.floor(raw))
}

/** 工具入参取字符串（与 registry 的 str 同语义）。 */
function str(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return String(value)
}

async function main(): Promise<void> {
  startupProfiler.mark('server:start')
  // P5-7：非法租户 id 直接失败，避免半启动后写到错误目录。
  assertTenantId()
  const tenant = tenantInfo()
  if (tenant.isolated) console.log(`[wexora-server] 租户 ${tenant.tenantId}：${tenant.dataDir}`)
  const host = process.env.WEXORA_SERVER_HOST ?? '127.0.0.1'
  const port = envNumber('WEXORA_SERVER_PORT', 8000)

  // 清理上次异常退出 / rename 失败残留的 `.*.tmp`，避免下次写撞上仍被占用的旧文件。
  cleanupStaleTmp(dataDir())
  startupProfiler.mark('tmp:cleaned')

  const settings = new SettingsService()
  startupProfiler.mark('settings:created')
  const credentials = new CredentialsService()
  // T-9：备份恢复后由 BackupService 回调重载凭据，解密失败显式报错。
  setBackupCredentialRestorer(() => credentials.reload())
  // 已导出的环境变量作为凭据来源，省去重复填写。
  credentials.seedFromEnvironment([
    'DEEPSEEK_API_KEY',
    'LONGCAT_API_KEY',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'DASHSCOPE_API_KEY',
    'MOONSHOT_API_KEY',
    'ZHIPU_API_KEY',
    'MINIMAX_API_KEY',
  ])

  startupProfiler.mark('settings:loaded')
  const llm = new LlmService(settings, credentials)
  startupProfiler.mark('llm:ready')

  // 默认模型选择命名空间（设置页读取）。
  settings.register({
    ns: 'agent-default-model',
    schema: compileSchema(
      objectNode({
        provider: { type: 'string', meta: {} },
        model: { type: 'string', meta: {} },
        reasoningEffort: { type: 'string', meta: {} },
      }),
    ),
    base: {},
    applies: 'live',
  })

  // 模型路由：短任务用快模型，长/复杂任务用强模型；未配置时沿用会话选择。
  for (const ns of ['agent-fast-model', 'agent-strong-model']) {
    settings.register({
      ns,
      schema: compileSchema(
        objectNode({
          provider: { type: 'string', meta: {} },
          model: { type: 'string', meta: {} },
        }),
      ),
      base: {},
      applies: 'live',
    })
  }
  // 模型回退链：逗号分隔的 `provider/model`，首包前失败时依次尝试。
  settings.register({
    ns: 'agent-fallback-models',
    schema: compileSchema(objectNode({ models: { type: 'string', meta: {} } })),
    base: { models: '' },
    applies: 'live',
  })

  // 客户端各域写入的偏好命名空间。缺一个，对应界面就会「写了但存不上」——
  // 例如 ui-onboarding 缺失会让模型页的内测声明永远确认不了。
  for (const ns of [
    'ui-onboarding', // 模型页内测声明（welcomeNoticeVersion）
    'ui-conversation', // 输入框提交策略
    'locale', // 语言偏好
    'commands', // 斜杠命令
    'goals', // 会话目标
    // 会话级访问模式（composer 三档）持久化体：{ modes: { [sessionId]: mode } }。
    'session-access-mode',
    // 信任层级：{ tier: 'local' | 'server' | 'auto' }。
    'trust',
    // 提示词分层：{ projectChannel: 'user' | 'developer' }。默认 user。
    'prompt-trust',
  ]) {
    settings.register({
      ns,
      schema: compileSchema(objectNode()),
      // 框架的「内测声明」按 welcomeNoticeVersion 精确匹配判定是否已确认。
      // 预置当前版本 = 默认已确认，不再每次启动弹「内测声明」。
      // 框架升级改了版本号时，这里同步改（见 dsh-client-ui-settings-models
      // 的 WELCOME_NOTICE_VERSION）。
      base: ns === 'ui-onboarding' ? { welcomeNoticeVersion: '2026-08-13.1' } : {},
      applies: 'live',
    })
  }
  // 恢复会话访问模式（持久化在 settings 命名空间 `session-access-mode`）。
  // 必须在命名空间注册之后：未注册时 settings.value 读不到 user 层。
  try {
    restoreSessionAccessModes(JSON.stringify(settings.value<unknown>('session-access-mode') ?? {}))
  } catch (error) {
    console.warn('[wexora-server] 会话访问模式恢复失败：', error)
  }
  // 恢复信任层级（P0-05）。未配置时按部署属性自动推断（auto）。
  try {
    const trust = settings.value<unknown>('trust')
    const tier = typeof trust === 'object' && trust !== null ? (trust as { tier?: unknown }).tier : undefined
    if (tier === 'local' || tier === 'server' || tier === 'auto') setConfiguredTier(tier)
  } catch (error) {
    console.warn('[wexora-server] 信任层级恢复失败：', error)
  }
  // 外观偏好：官方 ThemeRuntime.adopt() 读 `preference` 字段；缺字段会得到
  // undefined 并抛「theme registry lost “undefined”」（每次启动必现）。
  settings.register({
    ns: 'ui-theme',
    schema: compileSchema(objectNode({ preference: { type: 'string', meta: {} } })),
    base: { preference: 'system' },
    applies: 'live',
  })
  // 首次引导的偏好：默认称呼 / 提示音 / 默认工作区 / 默认角色。
  // 引导弹框只写这里；会话创建与系统提示词按这里的值生效。
  settings.register({
    ns: 'wexora-onboarding',
    schema: compileSchema(
      objectNode({
        address: { type: 'string', meta: {} },
        sound: { type: 'string', meta: {} },
        soundEnabled: { type: 'boolean', meta: {} },
        defaultWorkspaceId: { type: 'string', meta: {} },
        defaultAgentPreset: { type: 'string', meta: {} },
      }),
    ),
    base: {
      address: '你',
      sound: 'ethereal',
      soundEnabled: true,
      defaultWorkspaceId: '',
      defaultAgentPreset: '',
    },
    applies: 'live',
  })
  // 长期记忆开关：注入召回片段、回合结束后启发式自动提炼（默认开启，live 生效）。
  settings.register({
    ns: 'wexora-memory',
    schema: compileSchema(
      objectNode({
        injectEnabled: { type: 'boolean', meta: {} },
        autoExtractEnabled: { type: 'boolean', meta: {} },
        autoExtractMode: { type: 'string', meta: {} },
      }),
    ),
    base: {
      injectEnabled: true,
      autoExtractEnabled: true,
      autoExtractMode: 'heuristic',
    },
    applies: 'live',
  })
  // 生命周期钩子（PreToolUse / PostToolUse）全局总开关：默认关闭（双门槛安全默认）。
  settings.register({
    ns: 'wexora-hooks',
    schema: compileSchema(objectNode({ enabled: { type: 'boolean', meta: {} } })),
    base: { enabled: false },
    applies: 'live',
  })
  setHooksGlobalEnabledProvider(() => settings.value<{ enabled?: boolean }>('wexora-hooks').enabled === true)
  // Agent 预设默认值：官方 dsh-client-ui-agent-preset 读写的是
  // `agent-presets.default`；旧键 `wexora-onboarding.defaultAgentPreset`
  // 保留读取，启动时迁移一次，避免两边各写各的。
  settings.register({
    ns: 'agent-presets',
    schema: compileSchema(objectNode({ default: { type: 'string', meta: {} } })),
    base: { default: '' },
    applies: 'live',
  })
  // C-10：子智能体并发 / 深度与工具并行上限（DSH live settings 语义：每次执行热读，无需重启）。
  subagentSettingsRef = settings
  settings.register({
    ns: 'agent-subagents',
    schema: compileSchema(
      objectNode({
        maxConcurrent: { type: 'number', meta: {} },
        maxDepth: { type: 'number', meta: {} },
      }),
    ),
    base: { maxConcurrent: 4, maxDepth: 2 },
    applies: 'live',
  })
  settings.register({
    ns: 'agent-tools',
    schema: compileSchema(objectNode({ maxParallel: { type: 'number', meta: {} } })),
    base: { maxParallel: 10 },
    applies: 'live',
  })
  // L-8：辅助模型与思考预算分派表（title / summary / eval / subagent[role] / thinkingBudget）。
  settings.register({
    ns: 'agent-model-routing',
    schema: compileSchema(objectNode()),
    base: {},
    applies: 'live',
  })
  setMaxParallelToolsProvider(() => {
    const value = settings.value<{ maxParallel?: unknown }>('agent-tools').maxParallel
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 16 ? Math.floor(value) : undefined
  })
  try {
    const legacy = settings.value<{ defaultAgentPreset?: string }>('wexora-onboarding').defaultAgentPreset
    const current = settings.value<{ default?: string }>('agent-presets').default
    if (typeof legacy === 'string' && legacy.length > 0 && (typeof current !== 'string' || current.length === 0)) {
      settings.update('agent-presets', { default: legacy })
    }
  } catch (error) {
    console.warn('[wexora-server] Agent 预设默认值迁移失败：', error)
  }
  // 工作流 LLM 选择（engine.ts 的 llm 节点用）；未配置时用第一个已登记供应商的默认模型。
  settings.register({
    ns: 'workflow',
    schema: compileSchema(objectNode({
      provider: { type: 'string', meta: {} },
      model: { type: 'string', meta: {} },
    })),
    base: {},
    applies: 'live',
  })
  // 工作流变量 / secret（P5-06）：节点里用 `{{secrets.KEY}}` 引用。
  settings.register({
    ns: 'workflow-secrets',
    schema: compileSchema(objectNode({
      secrets: { type: 'object', meta: {} },
    })),
    base: { secrets: {} },
    applies: 'live',
  })
  // 工作流允许清单（P5-13）：逗号分隔的工作流 id；空 = 不限制。
  settings.register({
    ns: 'workflow-allowlist',
    schema: compileSchema(objectNode({
      allowed: { type: 'string', meta: {} },
    })),
    base: { allowed: '' },
    applies: 'live',
  })

  const workspace = new WorkspaceService()
  const agentPresets = new AgentPresetService()
  // P1-3：工作区根目录也参与预设发现（<workspace>/agent-presets）。
  try {
    agentPresets.setWorkspaceRoots(workspace.list().items.map((item) => item.path))
  } catch {
    /* 工作区不可用时只扫描数据目录 */
  }
  const goals = new GoalService()
  const skills = new SkillService()
  skills.startWatcher()
  startupProfiler.mark('skills:loaded')
  // registryRef 提前声明：MCP 工具面变化时要重新注册到 agent 工具表。
  let registryRef!: ToolRegistry
  const mcp = new McpService(() => {
    void registryRef?.registerMcpTools().catch((error) => {
      console.warn('[wexora-server] MCP 工具面注册失败：', error)
    })
  }, credentials)
  setBackupMcpReloader(() => mcp.reload())
  startupProfiler.mark('mcp:loaded')
  // P2-10：MCP sampling —— 服务器借用当前会话的模型补全。
  // 用会话选中的模型；没选模型时明确报错，不静默降级到默认模型。
  mcp.setSamplingHandler(async (params) => {
    const sessionId = currentToolSession()
    const selection = sessionId === undefined ? undefined : sessions.currentSelection(sessionId)
    if (selection === undefined) throw new Error('当前会话没有选中模型，无法响应 sampling 请求')
    const route = llm.resolveRoute(selection.provider)
    const messages = Array.isArray(params.messages)
      ? (params.messages as Array<Record<string, unknown>>).map((message) => ({
          role: typeof message.role === 'string' ? message.role : 'user',
          content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''),
        }))
      : []
    const system = typeof params.systemPrompt === 'string' ? params.systemPrompt : ''
    const maxTokens = typeof params.maxTokens === 'number' ? params.maxTokens : 1024
    // L-9：MCP sampling 借用本会话的模型，是真实计费调用 —— 旧实现既不传
    // 输出上限（只把返回文本切成 maxTokens*4 字符，与 token 无关），也从不记账。
    const startedAt = Date.now()
    let text = ''
    let usage: Record<string, unknown> | undefined
    for await (const chunk of chatStream({
      provider: selection.provider,
      model: selection.model,
      messages: [
        ...(system.length === 0 ? [] : [{ role: 'system', content: system }]),
        ...messages,
      ],
      route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey },
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      maxOutputTokens: maxTokens,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'usage') usage = chunk.usage as Record<string, unknown>
    }
    recordLlmCall({
      purpose: 'sampling',
      provider: selection.provider,
      model: selection.model,
      usage,
      durationMs: Date.now() - startedAt,
      ok: true,
      ...(sessionId === undefined ? {} : { sessionId }),
    })
    return {
      model: selection.model,
      stopReason: 'endTurn',
      role: 'assistant',
      content: { type: 'text', text: text.slice(0, maxTokens * 4) },
    }
  })
  const jobs = new JobService()
  // 后台任务完成通知（P5-10）：host 面事件，前端 / 托盘可订阅。
  jobs.setFinishListener((job) => {
    eventBus.publishHost('host/job-finished', {
      type: 'host/job-finished',
      jobId: job.id,
      status: job.status,
      name: job.name,
    })
  })

  // 统一的 LLM 调用入口（会话与工作流共用）。
  //
  // L-9：所有**非主对话**的 LLM 调用都从这里过。之前 usage 只在
  // `sessions.ts` 的 chat 路径落账，于是标题生成 / workflow llm 节点 /
  // 预设评测 / 模型对比这些真实计费的调用在报表里恒为 0。
  // `purpose` 必填，调用方必须说明这笔钱是为谁花的。
  const runLlm = (
    provider: string,
    model: string,
    messages: Array<{ role: string; content: string }>,
    system?: string,
    meta: {
      purpose: 'title' | 'session-title' | 'workflow' | 'eval' | 'compare' | 'subagent'
      sessionId?: string
      botId?: string
      goalId?: string
      maxOutputTokens?: number
      timeoutMs?: number
    } = { purpose: 'workflow' },
  ) => {
    const route = llm.resolveRoute(provider)
    const withSystem =
      system !== undefined && system.length > 0 ? [{ role: 'system', content: system }, ...messages] : messages
    const startedAt = Date.now()
    return chat({
      provider,
      model,
      messages: withSystem,
      route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey },
      purpose: meta.purpose,
      ...(meta.maxOutputTokens !== undefined
        ? { maxOutputTokens: meta.maxOutputTokens }
        : route.defaultMaxTokens === undefined
          ? {}
          : { maxOutputTokens: route.defaultMaxTokens }),
      ...(meta.timeoutMs !== undefined ? { totalTimeoutMs: meta.timeoutMs } : {}),
    })
      .then((reply) => {
        // 失败也要记账（重试前的那次照样计费），所以 catch 分支同样落账。
        recordLlmCall({
          purpose: meta.purpose,
          provider,
          model,
          usage: reply.usage,
          durationMs: Date.now() - startedAt,
          ok: true,
          ...(meta.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
          ...(meta.botId === undefined ? {} : { botId: meta.botId }),
          ...(meta.goalId === undefined ? {} : { goalId: meta.goalId }),
        })
        return reply
      })
      .catch((error: unknown) => {
        recordLlmCall({
          purpose: meta.purpose,
          provider,
          model,
          usage: undefined,
          durationMs: Date.now() - startedAt,
          ok: false,
          ...(meta.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
          ...(meta.botId === undefined ? {} : { botId: meta.botId }),
          ...(meta.goalId === undefined ? {} : { goalId: meta.goalId }),
        })
        throw error
      })
  }

  // 首轮回复后的会话标题生成（`dsh-session-title-llm` 的对齐实现）。
  // 异步执行、失败由 SessionService 静默回退到「用户首句前 40 字」。
  const generateSessionTitle: SessionTitleGenerator = async ({ text, provider, model, maxOutputTokens, timeoutMs, purpose }) => {
    const reply = await runLlm(
      provider,
      model,
      [{
        role: 'user',
        content: [
          '你是一个会话标题生成器。请根据用户的第一条消息，生成一个简短的中文标题。',
          '要求：8 到 16 个字，概括主题，不含结尾标点，不要加引号，不要解释，只输出标题本身。',
          '',
          `用户消息：${text.slice(0, 1200)}`,
        ].join('\n'),
      }],
      undefined,
      // L-9：标题生成是独立计费调用，必须记进报表（否则这部分成本恒为 0）。
      // L-8：purpose 透传 `session-title`（适配器自动关思考 + 输出 ≤64），带 15s 总超时。
      {
        purpose: purpose === 'session-title' ? 'session-title' : 'title',
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    )
    // 模型未必遵守字数要求（实测可能整句返回），这里兜底：取首行、去引号、截断到 16 字。
    const firstLine = reply.text.trim().split(/\r?\n/)[0]?.trim() ?? ''
    return firstLine.replace(/^[「『"'“']+|[」』"'”']+$/g, '').slice(0, 16)
  }

  // 工具注册中心与工作流互相引用，用延迟绑定打破循环。
  // plans 也在之后构造，checkpoint 的审批等待同样延迟绑定。
  let plansRef: import('./services/plans.js').PlanService | undefined
  let subagentsRef: SubagentService | undefined
  // 显式标注类型：构造参数里通过延迟绑定引用了 workflows 自身，
  // 不标注会让 TS 把类型推断成 any（TS7022/TS7023）。
  const workflows: WorkflowService = new WorkflowService({
    // A-5：把工作流节点的取消信号经 ALS 传给 registry.run → currentToolSignal()。
    tools: {
      run: (name, args, opts) =>
        opts?.signal !== undefined
          ? runWithToolSignal(opts.signal, () => registryRef.run(name, args))
          : registryRef.run(name, args),
    },
    secrets: (() => {
      const value = settings.value<{ secrets?: Record<string, unknown> }>('workflow-secrets')
      const secrets = value?.secrets ?? {}
      return Object.fromEntries(
        Object.entries(secrets)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([key, item]) => [key, item]),
      )
    })(),
    isAllowed: (workflowId) => {
      const value = settings.value<{ allowed?: string }>('workflow-allowlist')
      const raw = typeof value?.allowed === 'string' ? value.allowed : ''
      const allowed = raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
      return allowed.length === 0 || allowed.includes(workflowId)
    },
    llm: {
      chat: async (messages, system) => {
        // 工作流 LLM 可配置：settings 里 workflow.provider / workflow.model。
        // 未提供时用「第一个已登记供应商的默认模型」，不再写死 deepseek。
        const view = settings.view('workflow')
        const raw = view.value as Record<string, unknown>
        const fallback = llm.defaultSelection()
        const provider = typeof raw.provider === 'string' && raw.provider.length > 0 ? raw.provider : fallback?.provider
        const model = typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : fallback?.model
        if (provider === undefined || model === undefined) {
          throw new Error('工作流未配置模型，且当前没有已登记的供应商')
        }
        const reply = await runLlm(provider, model, messages, system, { purpose: 'workflow' })
        return reply.text
      },
    },
    waitForDecision: async (runId, node) => {
      // B-2：人工闸门必须区分「真的批准了」与「超时 / 没有人工通道」。
      // 旧实现把两者都返回 node.default_decision，等于「审批超时 = 自动通过」，
      // 于是定时运行的工作流会静默越过人工确认。现在把 outcome 一并交给引擎，
      // 由引擎按 fail-closed 处理（挂起或失败），不再借用默认值表达「没等到」。
      let sessionId: string | undefined
      try {
        sessionId = workflows.getRun(runId).sessionId
      } catch {
        /* run 记录尚未落库 */
      }
      if (plansRef === undefined || sessionId === undefined || sessionId.length === 0) {
        // 定时 / 自动触发：没有人类在等这个审批 → 挂起，等 resumeWithDecision。
        return { decision: node.default_decision, outcome: 'unavailable' as const }
      }
      const approve = node.options.find((option) => option.kind === 'approve')?.id
      const approval = plansRef.requestApproval({
        sessionId,
        toolName: `workflow.checkpoint.${node.id}`,
        reason: `工作流节点「${node.id}」等待人工决策`,
      })
      const outcome = await plansRef.waitForApproval(approval.approvalId)
      if (outcome === 'allowed-once') {
        return {
          decision: approve ?? node.default_decision,
          outcome: 'approved' as const,
        }
      }
      if (outcome === 'timeout') {
        return {
          decision: node.default_decision,
          outcome: 'timeout' as const,
          reason: `审批超时（${approval.approvalId}）`,
        }
      }
      if (outcome === 'cancelled' || outcome === 'unavailable') {
        return {
          decision: node.default_decision,
          outcome: 'unavailable' as const,
          reason: `审批通道不可用（${outcome}）`,
        }
      }
      return { decision: node.default_decision, outcome: 'rejected' as const }
    },
    runSubagent: async ({ runId, prompt, role, tools, signal }) => {
      if (subagentsRef === undefined) return { skipped: true, reason: '子智能体服务未就绪' }
      let sessionId = ''
      try {
        sessionId = workflows.getRun(runId).sessionId
      } catch {
        /* run 记录尚未落库 */
      }
      const result = await subagentsRef.runAndWait(sessionId, prompt, {
        ...(role === undefined ? {} : { role }),
        ...(tools === undefined ? {} : { toolAllowlist: tools }),
        ...(signal === undefined ? {} : { signal }),
      })
      return { childSessionId: result.childSessionId, status: result.status, text: result.text }
    },
    runSubworkflow: async ({ runId, id, inputs, signal }) => {
      // P4-B：之前用 `getRun(id)`（id 是子工作流 id，不是 runId），永远查不到
      // 父 run，子工作流拿不到父会话，节点里的写 / 执行工具会失败。
      let sessionId = ''
      try {
        sessionId = workflows.getRun(runId).sessionId
      } catch {
        /* run 记录尚未落库 */
      }
      const run = await workflows.run(id, inputs, sessionId, signal)
      return { runId: run.runId, status: run.status, outputs: run.outputs }
    },
  })
  const registry = new ToolRegistry(skills, mcp, jobs, workflows)
  registryRef = registry
  startupProfiler.mark('registry:created')
  // 定时调度（P5-08）：每 30s 检查到期任务。
  const scheduler = new SchedulerService({
    run: (workflowId, inputs) => workflows.run(workflowId, inputs, ''),
  })
  scheduler.start()
  // P4-3：定时任务失败 → 审计 + 任务中心。前端在「定时任务」面板里能看到
  // 失败原因；连续失败到阈值会自动停用（见 scheduler.ts）。
  scheduler.setFailureHandler((failure) => {
    auditLog.record({
      type: failure.final ? 'schedule.failed' : 'schedule.retry',
      actor: 'scheduler',
      target: failure.scheduleId,
      outcome: failure.final ? 'failed' : 'retrying',
      data: {
        name: failure.name,
        workflowId: failure.workflowId,
        attempt: failure.attempt,
        maxAttempts: failure.maxAttempts,
        error: failure.error,
      },
      ...(failure.final ? { alert: true } : {}),
    })
  })
  // 事件触发（P5-09）：文件 / 消息 / webhook。
  const triggers = new TriggerService({
    run: (workflowId, inputs) => workflows.run(workflowId, inputs, ''),
  })
  triggers.start()
  startupProfiler.mark('triggers:started')
  void registry.registerMcpTools().catch((error) => {
    console.warn('[wexora-server] 初始 MCP 工具注册失败：', error)
  })
  // 任务板与问答：todo_write / ask_user_question。
  // register 内部会 allowTool（两者都无需审批）。
  registry.register(TODO_TOOL)
  registry.register(QUESTION_TOOL)
  // 自定义 HTTP 工具（P3-13 / T-10）：注入凭据库迁移敏感 header 为 $ref，
  // 登记动态权限表并同步进 ToolRegistry（创建 / 删除后即时生效，经审批与只读闸门）。
  setCustomToolCredentials(credentials)
  setCustomToolRegistrySync((defs, removedNames) => {
    for (const name of removedNames) registry.unregister(name)
    for (const definition of defs) registry.register(definition)
  })
  startupProfiler.mark('custom-tools:registered')

  // 技能沉淀（P6-12）：把成功做法写成可复用技能。
  registry.register({
    name: 'skill_capture',
    description:
      '把本次任务中验证有效的做法沉淀为可复用技能（名称 + 说明 + 步骤 + 触发词）。只在确有复用价值时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '技能名（小写短横线）' },
        description: { type: 'string', description: '一句话说明' },
        instruction: { type: 'string', description: '完整步骤 / 注意事项' },
        triggers: { type: 'array', items: { type: 'string' }, description: '触发词' },
        allowed_tools: { type: 'array', items: { type: 'string' }, description: '需要的工具' },
      },
      required: ['name', 'description', 'instruction'],
    },
    run: async (args) => {
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      const description = typeof args.description === 'string' ? args.description.trim() : ''
      const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : ''
      if (name.length === 0 || description.length === 0 || instruction.length === 0) {
        return { content: 'name / description / instruction 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'required fields' } }
      }
      try {
        const skill = skills.create({
          name,
          description,
          instruction,
          ...(Array.isArray(args.triggers) ? { triggers: args.triggers.filter((item): item is string => typeof item === 'string') } : {}),
          ...(Array.isArray(args.allowed_tools) ? { allowed_tools: args.allowed_tools.filter((item): item is string => typeof item === 'string') } : {}),
        })
        return { output: { id: skill.id, name: skill.name }, content: `已创建技能：${skill.name}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'SKILL_CAPTURE_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  // 计划模式：模型先提交计划，用户批准后才允许写 / 执行。
  // 与 PlanService 共用 `setPlanMode` 状态；批准 / 拒绝 / 取消由 plans.ts 清状态。
  registry.register({
    name: 'plan_mode',
    description:
      '进入或退出计划模式。进入时提交一份计划提案（title + summary + items），用户批准后才能执行写文件 / 编辑 / shell 等工具。执行过程中用 plan_update 逐步把条目标成 completed，全部完成后调用 plan_mode(active=false) 退出计划模式。',
    inputSchema: {
      type: 'object',
      properties: {
        active: { type: 'boolean', description: 'true = 进入计划模式并提交提案；false = 退出计划模式' },
        title: { type: 'string', description: '计划标题（active=true 时必填）' },
        summary: { type: 'string', description: '计划摘要' },
        items: {
          type: 'array',
          description: '计划事项',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              note: { type: 'string' },
            },
            required: ['content'],
          },
        },
      },
      required: ['active'],
    },
    run: async (args) => {
      const sessionId = currentToolSession()
      if (sessionId === undefined) {
        return { content: 'plan_mode 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      if (args.active !== true) {
        const current = plansRef?.projection(sessionId)
        if (current?.proposal.status !== 'approved') {
          return {
            content: '计划尚未批准，不能退出计划模式',
            isError: true,
            error: { code: 'PLAN_NOT_APPROVED', message: 'plan not approved' },
          }
        }
        setPlanMode(sessionId, false)
        clearPlanExecutionMode(sessionId)
        return { output: { active: false }, content: '已退出计划模式' }
      }
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      if (title.length === 0) {
        return { content: '进入计划模式需要 title', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'title required' } }
      }
      if (plansRef === undefined) {
        return { content: '计划服务不可用', isError: true, error: { code: 'PLAN_UNAVAILABLE', message: 'plans unavailable' } }
      }
      const items = Array.isArray(args.items)
        ? args.items
            .filter((item): item is { content: string; note?: string } => {
              return item !== null && typeof item === 'object' && typeof (item as { content?: unknown }).content === 'string'
            })
            .map((item) => ({
              content: item.content,
              ...(typeof item.note === 'string' ? { note: item.note } : {}),
            }))
        : []
      const result = plansRef.start(
        sessionId,
        title,
        typeof args.summary === 'string' ? args.summary : '',
        items,
      )
      setPlanMode(sessionId, true)
      // P3-39 / Plan 审批卡：带 plan-review intent + Markdown detail，前端专属卡片
      // 支持编辑 Markdown、行级批注与选择执行模式（逐步 / 自动 / Goal）；官方 PlanReviewPanel 兜底。
      try {
        const planMarkdown = formatPlanMarkdown(
          title,
          typeof args.summary === 'string' ? args.summary : '',
          items,
        )
        const askPromise = questionService.ask(
          sessionId,
          [
            {
              id: 'plan-approval',
              question: `批准计划「${title}」？`,
              header: '计划审批',
              detail: planMarkdown,
              intent: { kind: 'plan-review', approve: '批准并执行' },
              options: [
                { label: '批准并执行', description: '按选定执行模式开始实施（逐步 / 自动 / Goal 循环）' },
                { label: '拒绝', description: '不执行这份计划' },
              ],
            },
          ],
          { signal: currentToolSignal() },
        )
        // questionService.ask 同步登记 pending：立即取回本次 rpcId 绑定 proposalId，
        // 供前端卡片通过 `plan.reviewContext` 精确找到本提案（支持同会话多提案不串）。
        const pendingRpc = questionService
          .pendingQuestions(sessionId)
          .filter((row) => row.questions.some((q) => q.id === 'plan-approval' && q.intent?.kind === 'plan-review'))
          .at(-1)
        if (pendingRpc !== undefined) bindPlanReviewQuestion(pendingRpc.rpcId, result.proposal.id)
        const answer = await askPromise
        const first = answer.answers[0]
        const selected = first?.selected[0]
        const feedback = typeof first?.custom === 'string' ? first.custom.trim() : ''
        if (selected === '批准并执行') {
          const meta = consumePlanReviewMeta(result.proposal.id)
          const mode = meta?.mode ?? 'auto'
          const closed = plansRef.approve(sessionId, result.proposal.id, '对话内批准', mode).proposal
          activatePlanExecutionMode(sessionId, closed.id, mode)
          const idList = closed.items
            .map((it, index) => `${index + 1}. [itemId=${it.id}] ${it.content}${it.note !== undefined ? `（${it.note}）` : ''}`)
            .join('\n')
          const head = [
            `计划已批准：${closed.title}（proposalId=${closed.id}）`,
            `执行模式：${mode === 'stepwise' ? '逐步审阅执行 (stepwise)' : mode === 'goal' ? 'Goal 循环执行 (goal)' : '自动执行 (auto)'}`,
          ]
          const planDoc = closed.markdown ?? planMarkdown
          if (mode === 'stepwise') {
            return {
              output: { ...closed, executionMode: mode },
              content: [
                ...head,
                '【逐步审阅执行规则】本轮只执行当前第 1 个未完成条目；完成后调用 plan_update 把它的 itemId 标为 completed，然后向用户汇报本步结果并直接结束本轮，等待用户回复确认。不要在本轮继续调用写文件 / 执行命令工具处理后续条目（系统有逐步门禁硬拦截）。',
                '计划条目（用方括号里的 itemId 更新状态）：',
                idList.length > 0 ? idList : '（用户未列编号步骤，按下方计划全文执行首步）',
                '用户确认的计划全文：',
                planDoc,
              ].join('\n\n'),
            }
          }
          if (mode === 'goal') {
            let goalNote = ''
            try {
              const created = ensureGoalForPlan(goals, sessionId, closed, meta?.maxGoalRounds)
              goalNote = `已建立 Goal 循环目标（最多 ${created.rounds} 轮${created.replaced ? '，已替换旧目标' : ''}）：回合结束时若目标仍 active 且未到轮次上限，系统会自动续跑下一轮。全部条目完成后请调用 goal(action='complete') 并调用 plan_mode(active=false) 收尾。`
            } catch (goalError) {
              goalNote = `Goal 建立失败（${goalError instanceof Error ? goalError.message : String(goalError)}），请改为在当前回合内连续执行完所有条目。`
            }
            return {
              output: { ...closed, executionMode: mode },
              content: [
                ...head,
                goalNote,
                '请立即开始执行计划条目，每完成一项调用 plan_update 用对应 itemId 标为 completed。',
                idList,
                '用户确认的计划全文：',
                planDoc,
              ].join('\n\n'),
            }
          }
          return {
            output: { ...closed, executionMode: mode },
            content: [
              ...head,
              '请按顺序连续执行全部条目，中途不要停下等确认；每完成一项调用 plan_update 用对应 itemId 标为 completed，全部完成后调用 plan_mode(active=false) 并给出总结。',
              idList.length > 0 ? `计划条目：\n${idList}` : '',
              '用户确认的计划全文：',
              planDoc,
            ].filter(Boolean).join('\n\n'),
          }
        }
        if (feedback.length > 0) {
          // 用户提交批注 / 修订意见：保持 pending 与计划模式门禁，让模型在本回合内直接修订重提。
          const freshPending = plansRef.get(sessionId, result.proposal.id)
          return {
            output: { ...freshPending, status: 'pending', revisionRequested: true, feedback },
            content:
              `用户暂未批准计划「${title}」，提出了以下修订意见（含行级批注 / 修改稿）：\n\n${feedback}\n\n` +
              '请根据上述意见修订计划后，立即再次调用 plan_mode(active=true, title=..., summary=..., items=...) 提交新版本（当前仍处于计划模式，写/执行工具继续被拦截，直到新提案获批）。',
          }
        }
        const rejected = plansRef.reject(sessionId, result.proposal.id, '对话内拒绝').proposal
        clearPlanExecutionMode(sessionId)
        return {
          output: { ...rejected, status: 'rejected' },
          content: `用户已拒绝计划「${title}」。请先简要询问用户希望调整的方向，在用户给出新指示前不要执行写文件或命令。`,
        }
      } catch {
        // 用户取消 / 超时：保留 pending 提案，仍可去智能体页处理。
        return { output: result.proposal, content: `计划已提交，等待批准：${title}` }
      }
    },
  })

  // 计划执行：模型逐步把已批准计划的条目标成完成。没有这个工具时，计划条目
  // 永远停在 pending，回合结束会被误判成 stopped，任务反复「继续」。
  registry.register({
    name: 'plan_update',
    description:
      '更新已批准计划里的条目状态。每完成一项就调用一次，把对应 itemId 标为 completed；全部完成后调用 plan_mode(active=false) 退出计划模式。',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '要更新的条目',
          items: {
            type: 'object',
            properties: {
              itemId: { type: 'string', description: '条目 id（plan_mode 提交后返回的 items[].id）' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
              note: { type: 'string', description: '可选：进度备注' },
            },
            required: ['itemId', 'status'],
          },
        },
      },
      required: ['items'],
    },
    run: async (args) => {
      const sessionId = currentToolSession()
      if (sessionId === undefined) {
        return { content: 'plan_update 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      if (plansRef === undefined) {
        return { content: '计划服务不可用', isError: true, error: { code: 'PLAN_UNAVAILABLE', message: 'plans unavailable' } }
      }
      const proposal = plansRef.projection(sessionId)?.proposal
      if (proposal === undefined || proposal.status !== 'approved') {
        return {
          content: '没有已批准的计划可更新（先用 plan_mode 提交计划并等待批准）',
          isError: true,
          error: { code: 'PLAN_NOT_APPROVED', message: 'plan not approved' },
        }
      }
      const raw = Array.isArray(args.items) ? args.items : []
      const updated: string[] = []
      const failed: string[] = []
      for (const entry of raw) {
        if (entry === null || typeof entry !== 'object') continue
        const row = entry as { itemId?: unknown; status?: unknown; note?: unknown }
        const itemId = typeof row.itemId === 'string' ? row.itemId : ''
        const status = typeof row.status === 'string' ? row.status : ''
        if (itemId.length === 0 || status.length === 0) continue
        try {
          plansRef.updateItem(sessionId, proposal.id, itemId, {
            status: status as PlanItemStatus,
            ...(typeof row.note === 'string' ? { note: row.note } : {}),
          })
          updated.push(itemId)
          if (status === 'completed') recordPlanStepCompleted(sessionId)
        } catch {
          failed.push(itemId)
        }
      }
      return {
        output: { updated, failed },
        content:
          `已更新 ${updated.length} 个计划条目` +
          (failed.length > 0 ? `；${failed.length} 个失败（id 不存在或计划状态不允许）` : ''),
      }
    },
  })

  // 模型可调用的子任务：派发一个子会话，等它结束后把最终文本回给父模型。
  // 深度限制 2，避免 task → task → task 无限递归。
  registry.register({
    name: 'task',
    description:
      '派发一个子任务给子智能体（独立会话、独立上下文），等待它完成后返回最终文本。适合把可并行的调研 / 实现 / 审查工作拆出去；不要用它做简单的一步操作。',
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '子任务的一句话说明' },
        prompt: { type: 'string', description: '交给子智能体的完整任务说明' },
        context: { type: 'string', description: '可选：父任务摘要 / 约束，拼在任务前' },
        role: { type: 'string', description: '可选：子智能体角色名（如「审查员」「实现者」）' },
        template: { type: 'string', description: '可选：子智能体模板名（researcher / implementer / reviewer / planner 或自定义）' },
        model: {
          type: 'object',
          description: '可选：子智能体模型（{ provider, model }），优先于模板 model 与路由表',
          properties: { provider: { type: 'string' }, model: { type: 'string' } },
          required: ['provider', 'model'],
        },
        tools: {
          type: 'array',
          description: '可选：子智能体工具面裁剪，只允许这些工具名',
          items: { type: 'string' },
        },
        retry: { type: 'integer', minimum: 0, maximum: 3, description: '失败重试次数（默认 0）' },
        maxTokens: { type: 'integer', minimum: 1, description: '子智能体输出 token 配额' },
        maxCostUsd: { type: 'number', minimum: 0, description: '子智能体成本配额（USD），超过按失败返回' },
        timeout: { type: 'integer', minimum: 5, maximum: 3600, description: '超时秒数，默认 600' },
        isolation: {
          type: 'string',
          enum: ['shared', 'worktree'],
          description: 'shared = 共享工作区；worktree = git worktree 隔离（非 git 工作区自动回退）',
        },
        remote: {
          type: 'string',
          description: '可选：已配置的远程 agent id。传了就把任务派到那台机器执行（P4-8）。',
        },
      },
      required: ['description', 'prompt'],
    },
    run: async (args) => {
      const parentSessionId = currentToolSession()
      if (parentSessionId === undefined) {
        return { content: 'task 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const depth = getAgentDepth(parentSessionId)
      // P1-9：嵌套深度可配置（默认 2，上限 4）。复杂任务需要「规划者 →
      // 分解者 → 执行者」三层；超过上限时降级为「在当前层顺序执行」而不是
      // 直接报错，避免整个任务因为一次嵌套而失败。
      const maxDepth = subagentMaxDepth()
      if (depth >= maxDepth) {
        return {
          content: `子智能体嵌套过深（最多 ${maxDepth} 层）。请把这一步交给当前层直接完成，或拆成多个平级子任务。`,
          isError: true,
          error: { code: 'TASK_DEPTH_LIMIT', message: `depth limit ${maxDepth}` },
        }
      }
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt.length === 0) {
        return { content: 'task 需要 prompt', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'prompt required' } }
      }
      // P4-8：远程 agent。`remote` 指定已配置的远端 agent id，任务派到那台机器
      // 执行，结果回传。与本地子代理走同一条 `task` 入口，模型不需要知道区别。
      if (typeof args.remote === 'string' && args.remote.trim().length > 0) {
        const result = await runRemoteTask({
          agentId: args.remote.trim(),
          prompt,
          ...(typeof args.context === 'string' ? { context: args.context } : {}),
          ...(Array.isArray(args.tools)
            ? { tools: args.tools.filter((item): item is string => typeof item === 'string') }
            : {}),
          // 预算继承：远端回合与父会话共用同一份 token / 成本上限，
          // 跨机器也不该出现「本地超了、远端还在烧」的洞。
          ...(parentSessionId === undefined ? {} : { budget: sessions.budget(parentSessionId) }),
          resolveToken: (ref) => (ref === undefined ? undefined : credentials.resolve(ref)),
        })
        if (!result.ok) {
          return {
            content: `远程任务失败：${result.error ?? '未知原因'}`,
            isError: true,
            error: { code: 'REMOTE_TASK_FAILED', message: result.error ?? 'remote task failed' },
            output: result,
          }
        }
        return {
          output: result,
          content: result.text ?? '（远端任务完成，无输出）',
        }
      }
      const parentSelection = sessions.currentSelection(parentSessionId)
      // P4-6：模板名先在内置 / 用户模板里找，找不到再看项目里的
      // `.wexora/agents/*.md`（兼容 `.claude/agents`）。这样团队可以把
      // 「项目专用子代理」提交进仓库共享。
      const template: SubagentTemplate | undefined =
        typeof args.template === 'string'
          ? findSubagentTemplate(args.template) ??
            (() => {
              const cwd = sessions.cwdOf(parentSessionId)
              if (cwd === undefined) return undefined
              const file = findAgentFile(cwd, args.template as string)
              if (file === undefined) return undefined
              return {
                id: `file-${file.name}`,
                name: file.name,
                description: file.description,
                prompt: file.prompt,
                ...(file.tools === undefined ? {} : { tools: file.tools }),
                writeScope: undefined,
                sandbox: undefined,
                builtin: false,
              }
            })()
          : undefined
      const declaredTools =
        Array.isArray(args.tools) && args.tools.length > 0
          ? args.tools.filter((item): item is string => typeof item === 'string')
          : template?.tools
      // P1-8：子智能体能力 = 父能力 ∩ 声明能力。父能力是硬边界，声明超出时
      // 降级并打日志，不报错。
      const parentSandbox = sessionSandboxOverride(parentSessionId)
      const parentWriteScope = sessions.writeScopeOf(parentSessionId)
      const parentCaps: SubagentCapabilities = {
        ...(sessions.toolAllowlistOf(parentSessionId) === undefined
          ? {}
          : { tools: sessions.toolAllowlistOf(parentSessionId) }),
        ...(parentSandbox === undefined ? {} : { sandbox: parentSandbox }),
        ...(parentWriteScope === undefined ? {} : { writeScope: parentWriteScope }),
      }
      const declaredCaps: SubagentCapabilities = {
        ...(declaredTools === undefined ? {} : { tools: declaredTools }),
        ...(template?.writeScope === undefined ? {} : { writeScope: template.writeScope }),
        ...(template?.sandbox === undefined ? {} : { sandbox: template.sandbox }),
      }
      const caps = intersectCapabilities(parentCaps, declaredCaps)
      if (isNarrowed(parentCaps, declaredCaps)) {
        console.warn(
          `[wexora-server] 子智能体「${template?.name ?? 'task'}」声明的能力被父会话收窄：${JSON.stringify(caps)}`,
        )
      }
      // L-8：模型解析顺序 args.model → template.model → 路由 subagent[role] → 父会话 selection。
      const roleName =
        typeof args.role === 'string' && args.role.trim().length > 0
          ? args.role.trim()
          : template?.name
      const childSelection = resolveSubagentModel({
        argModel: args.model,
        templateModel: template?.model,
        ...(roleName !== undefined ? { role: roleName } : {}),
        ...(template !== undefined ? { templateName: template.name } : {}),
        config: settings.value<ModelRoutingConfig>('agent-model-routing'),
        ...(parentSelection !== undefined ? { parentSelection } : {}),
      })
      try {
        // C-3：把回合取消信号透传给子智能体。之前点「停止」后子任务还要
        // 跑到 600s 超时才结束，父会话已经回到 idle，子会话仍在写文件。
        const signal = currentToolSignal()
        const result = await subagents.runAndWait(parentSessionId, prompt, {
          ...(childSelection !== undefined ? { selection: childSelection } : {}),
          depth: depth + 1,
          ...(signal === undefined ? {} : { signal }),
          ...(typeof args.context === 'string'
            ? { context: args.context }
            : template === undefined
              ? {}
              : { context: template.prompt }),
          ...(typeof args.role === 'string'
            ? { role: args.role }
            : template === undefined
              ? {}
              : { role: template.name }),
          ...(caps.tools === undefined ? {} : { toolAllowlist: caps.tools }),
          ...(caps.writeScope === undefined ? {} : { writeScope: caps.writeScope }),
          ...(caps.sandbox === undefined ? {} : { sandbox: caps.sandbox }),
          ...(typeof args.retry === 'number' ? { retry: args.retry } : {}),
          ...(typeof args.maxTokens === 'number' ? { maxTokens: args.maxTokens } : {}),
          ...(typeof args.maxCostUsd === 'number' ? { maxCostUsd: args.maxCostUsd } : {}),
          ...(typeof args.timeout === 'number' ? { timeoutMs: args.timeout * 1000 } : {}),
          ...(args.isolation === 'worktree' ? { isolation: 'worktree' as const } : {}),
        })
        const failed = result.status === 'error' || result.status === 'aborted'
        return {
          output: result,
          content:
            result.text.length > 0
              ? `${result.text}${result.tokens === undefined ? '' : `\n\n（子任务用量：${result.tokens} tokens${result.cost === undefined ? '' : ` / $${result.cost.toFixed(4)}`}）`}`
              : `子任务结束（${result.status}），没有返回正文`,
          ...(failed
            ? { isError: true, error: { code: 'SUBAGENT_FAILED', message: result.status } }
            : {}),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'TASK_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  // 并行子任务（P4-02）：一次派发多个子智能体，最多 4 个并发。
  registry.register({
    name: 'task_parallel',
    description:
      '并行派发多个子任务给子智能体，最多 4 个并发；所有子任务结束后按输入顺序返回结果。适合互不依赖的调研 / 多文件实现 / 多方案评审。',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: '子任务列表',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              prompt: { type: 'string' },
              role: { type: 'string' },
              context: { type: 'string' },
              isolation: {
                type: 'string',
                enum: ['shared', 'worktree'],
                description: 'shared = 共享工作区；worktree = git worktree 隔离（避免并发改同一文件）',
              },
              template: { type: 'string', description: '可选：子智能体模板名（researcher / implementer / reviewer / planner 或自定义）' },
              tools: { type: 'array', description: '可选：子智能体工具面裁剪，只允许这些工具名', items: { type: 'string' } },
              maxCostUsd: { type: 'number', minimum: 0, description: '该子任务成本配额（USD）' },
              model: {
                type: 'object',
                properties: { provider: { type: 'string' }, model: { type: 'string' } },
                required: ['provider', 'model'],
              },
            },
            required: ['description', 'prompt'],
          },
        },
        maxConcurrency: { type: 'integer', minimum: 1, maximum: 4, description: '并发上限，默认 4' },
        timeout: { type: 'integer', minimum: 5, maximum: 3600, description: '每个子任务超时秒数，默认 600' },
        fail_fast: {
          type: 'boolean',
          description: 'C-3：任一子任务失败 / 被取消时是否立刻取消其余子任务，默认 true',
          default: true,
        },
      },
      required: ['tasks'],
    },
    run: async (args) => {
      const parentSessionId = currentToolSession()
      if (parentSessionId === undefined) {
        return { content: 'task_parallel 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const depth = getAgentDepth(parentSessionId)
      const maxDepth = subagentMaxDepth()
      if (depth >= maxDepth) {
        return { content: `子智能体嵌套过深（最多 ${maxDepth} 层）`, isError: true, error: { code: 'TASK_DEPTH_LIMIT', message: `depth limit ${maxDepth}` } }
      }
      const rawTasks = Array.isArray(args.tasks) ? args.tasks : []
      const tasks = rawTasks
        .filter(
          (
            item,
          ): item is {
            description: string
            prompt: string
            role?: string
            context?: string
            isolation?: string
            template?: string
            tools?: string[]
            maxCostUsd?: number
            model?: { provider?: string; model?: string }
          } => {
            return (
              item !== null &&
              typeof item === 'object' &&
              typeof (item as { prompt?: unknown }).prompt === 'string' &&
              (item as { prompt: string }).prompt.trim().length > 0
            )
          },
        )
        .slice(0, 8)
      if (tasks.length === 0) {
        return { content: 'task_parallel 需要至少一个任务', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'tasks required' } }
      }
      // P4-16：预设可以收紧并发上限（subagents.maxConcurrent）。
      const presetMax = presetConfigOf(parentSessionId)?.subagents?.maxConcurrent
      const limit = Math.max(
        1,
        Math.min(4, typeof args.maxConcurrency === 'number' ? args.maxConcurrency : 4, presetMax ?? 4),
      )
      const selection = sessions.currentSelection(parentSessionId)
      const results: Array<{ description: string; childSessionId: string; text: string; status: string; error?: string }> = []
      let cursor = 0
      // C-3：回合取消信号 + fail_fast 共享控制器。
      const failFast = args.fail_fast !== false
      const sharedController = new AbortController()
      const turnSignal = currentToolSignal()
      if (turnSignal !== undefined) {
        if (turnSignal.aborted) sharedController.abort()
        else turnSignal.addEventListener('abort', () => sharedController.abort(), { once: true })
      }
      const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
        for (;;) {
          if (sharedController.signal.aborted) return
          const index = cursor
          cursor += 1
          if (index >= tasks.length) return
          const task = tasks[index] as {
            description: string
            prompt: string
            role?: string
            context?: string
            isolation?: string
            template?: string
            tools?: string[]
            maxCostUsd?: number
            model?: { provider?: string; model?: string }
          }
          try {
            // P4-7：每个并行子任务也能套模板 + 能力交集（父 ∩ 声明）。
            const template = task.template === undefined ? undefined : findSubagentTemplate(task.template)
            const declaredTools =
              Array.isArray(task.tools) && task.tools.length > 0 ? task.tools : template?.tools
            const parentSandbox = sessionSandboxOverride(parentSessionId)
            const parentWriteScope = sessions.writeScopeOf(parentSessionId)
            const parentCaps: SubagentCapabilities = {
              ...(sessions.toolAllowlistOf(parentSessionId) === undefined
                ? {}
                : { tools: sessions.toolAllowlistOf(parentSessionId) }),
              ...(parentSandbox === undefined ? {} : { sandbox: parentSandbox }),
              ...(parentWriteScope === undefined ? {} : { writeScope: parentWriteScope }),
            }
            const declaredCaps: SubagentCapabilities = {
              ...(declaredTools === undefined ? {} : { tools: declaredTools }),
              ...(template?.writeScope === undefined ? {} : { writeScope: template.writeScope }),
              ...(template?.sandbox === undefined ? {} : { sandbox: template.sandbox }),
            }
            const caps = intersectCapabilities(parentCaps, declaredCaps)
            const parallelSelection = resolveSubagentModel({
              argModel: task.model,
              templateModel: template?.model,
              ...(task.role !== undefined || template !== undefined ? { role: task.role ?? template?.name } : {}),
              ...(template !== undefined ? { templateName: template.name } : {}),
              config: settings.value<ModelRoutingConfig>('agent-model-routing'),
              ...(selection !== undefined ? { parentSelection: selection } : {}),
            })
            const result = await subagents.runAndWait(parentSessionId, task.prompt, {
              ...(parallelSelection !== undefined ? { selection: parallelSelection } : {}),
              depth: depth + 1,
              signal: sharedController.signal,
              // P1-19：继承父会话的工具面，避免只读会话派出全权限子代理。
              ...(caps.tools === undefined ? {} : { toolAllowlist: caps.tools }),
              ...(caps.writeScope === undefined ? {} : { writeScope: caps.writeScope }),
              ...(caps.sandbox === undefined ? {} : { sandbox: caps.sandbox }),
              ...(task.role === undefined && template === undefined ? {} : { role: task.role ?? template?.name }),
              ...(task.context === undefined && template === undefined ? {} : { context: task.context ?? template?.prompt }),
              // P4-A：每个子任务可单独选 worktree 隔离，避免并发改同一文件。
              ...(task.isolation === 'worktree' ? { isolation: 'worktree' as const } : {}),
              ...(typeof args.timeout === 'number' ? { timeoutMs: args.timeout * 1000 } : {}),
              ...(typeof task.maxCostUsd === 'number' ? { maxCostUsd: task.maxCostUsd } : {}),
            })
            results[index] = {
              description: task.description,
              childSessionId: result.childSessionId,
              text: result.text,
              status: result.status,
              ...(result.tokens === undefined ? {} : { tokens: result.tokens }),
              ...(result.cost === undefined ? {} : { cost: result.cost }),
            }
            // C-3：fail_fast 时一个失败就取消同批其余子任务。
            if (failFast && (result.status === 'error' || result.status === 'aborted')) sharedController.abort()
          } catch (error) {
            results[index] = {
              description: task.description,
              childSessionId: '',
              text: '',
              status: sharedController.signal.aborted ? 'aborted' : 'error',
              error: error instanceof Error ? error.message : String(error),
            }
            // C-3：fail_fast 时取消同批的其余子任务（它们会收到 aborted）。
            if (failFast) sharedController.abort()
          }
        }
      })
      await Promise.all(workers)
      const failed = results.filter((item) => item.status === 'error' || item.status === 'aborted').length
      return {
        output: { results },
        content: results
          .map((item, index) => `[${index + 1}] ${item.description}（${item.status}）\n${item.text || item.error || ''}`)
          .join('\n\n'),
        ...(failed > 0 ? { isError: true, error: { code: 'SUBAGENT_PARTIAL_FAILED', message: `${failed}/${results.length} 失败` } } : {}),
      }
    },
  })

  // 多智能体编排（P4-14）：角色轮转，直到 [done] 或达到轮次上限。
  registry.register({
    name: 'orchestrate',
    description:
      '多智能体协作：给定任务和若干角色（如研究员 / 实现者 / 审查员），按顺序轮转，每个角色看到之前的讨论，直到某个角色输出 [done] 或达到轮次上限。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '要协作完成的任务' },
        roles: {
          type: 'array',
          description: '角色列表',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '角色名' },
              prompt: { type: 'string', description: '角色职责 / 人设' },
              tools: {
                type: 'array',
                items: { type: 'string' },
                description: 'P5-1：该角色可用的工具子集（与父会话能力取交）；不填则继承父会话',
              },
            },
            required: ['name', 'prompt'],
          },
        },
        maxRounds: { type: 'integer', minimum: 1, maximum: 10, description: '最大轮次，默认 3' },
        retryPerRole: { type: 'integer', minimum: 0, maximum: 3, description: '单个角色失败时的重试次数（默认 0）' },
        budget: {
          type: 'object',
          description: 'P5-1：编排预算；超限时停止并返回 usage.exceeded',
          properties: {
            maxTokens: { type: 'integer', minimum: 1, description: '总输出 token 上限' },
            maxCostUsd: { type: 'number', minimum: 0, description: '总成本上限（USD）' },
          },
        },
        timeout: { type: 'integer', minimum: 5, maximum: 3600, description: '每轮子任务超时秒数，默认 600' },
        isolation: {
          type: 'string',
          enum: ['shared', 'worktree'],
          description: 'shared = 共享工作区；worktree = 每个角色在独立 worktree 里跑（避免互相覆盖）',
        },
      },
      required: ['task', 'roles'],
    },
    run: async (args) => {
      const parentSessionId = currentToolSession()
      if (parentSessionId === undefined) {
        return { content: 'orchestrate 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const depth = getAgentDepth(parentSessionId)
      const maxDepth = subagentMaxDepth()
      if (depth >= maxDepth) {
        return { content: `子智能体嵌套过深（最多 ${maxDepth} 层）`, isError: true, error: { code: 'TASK_DEPTH_LIMIT', message: `depth limit ${maxDepth}` } }
      }
      const task = typeof args.task === 'string' ? args.task.trim() : ''
      const roles = Array.isArray(args.roles)
        ? args.roles
            .filter((item): item is { name: string; prompt: string; tools?: string[] } => {
              return (
                item !== null &&
                typeof item === 'object' &&
                typeof (item as { name?: unknown }).name === 'string' &&
                typeof (item as { prompt?: unknown }).prompt === 'string'
              )
            })
            .map((item) => ({
              ...item,
              ...(Array.isArray(item.tools)
                ? { tools: item.tools.filter((tool): tool is string => typeof tool === 'string').slice(0, 64) }
                : {}),
            }))
            .slice(0, 6)
        : []
      if (task.length === 0 || roles.length === 0) {
        return { content: 'orchestrate 需要 task 和 roles', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'task/roles required' } }
      }
      const selection = sessions.currentSelection(parentSessionId)
      try {
        const budget =
          args.budget !== null && typeof args.budget === 'object'
            ? {
                ...(typeof (args.budget as { maxTokens?: unknown }).maxTokens === 'number'
                  ? { maxTokens: Math.max(1, Math.floor((args.budget as { maxTokens: number }).maxTokens)) }
                  : {}),
                ...(typeof (args.budget as { maxCostUsd?: unknown }).maxCostUsd === 'number'
                  ? { maxCostUsd: Math.max(0, (args.budget as { maxCostUsd: number }).maxCostUsd) }
                  : {}),
              }
            : undefined
        const result = await runOrchestration({
          task,
          roles,
          ...(typeof args.maxRounds === 'number' ? { maxRounds: args.maxRounds } : {}),
          ...(typeof args.retryPerRole === 'number' ? { retryPerRole: args.retryPerRole } : {}),
          ...(budget === undefined || Object.keys(budget).length === 0 ? {} : { budget }),
          ...(currentToolSignal() === undefined ? {} : { signal: currentToolSignal() }),
          runner: async ({ role, transcript, budget: roleBudget }) => {
            // C-3：编排期间点「停止」→ 取消当前角色，并让后续轮次直接结束。
            const signal = currentToolSignal()
            signal?.throwIfAborted()
            // P5-1：角色工具面 = 父会话能力 ∩ 角色声明（未声明则继承父会话）。
            const parentTools = sessions.toolAllowlistOf(parentSessionId)
            const roleTools =
              role.tools === undefined
                ? parentTools
                : parentTools === undefined
                  ? role.tools
                  : role.tools.filter((tool) => parentTools.includes(tool))
            const response = await subagents.runAndWait(parentSessionId, `${role.prompt}\n\n请基于上面的讨论继续。`, {
              selection,
              depth: depth + 1,
              role: role.name,
              context: transcript,
              ...(signal === undefined ? {} : { signal }),
              ...(args.isolation === 'worktree' ? { isolation: 'worktree' as const } : {}),
              ...(roleTools === undefined ? {} : { toolAllowlist: roleTools }),
              ...(roleBudget?.maxTokens === undefined ? {} : { maxTokens: roleBudget.maxTokens }),
              ...(roleBudget?.maxCostUsd === undefined ? {} : { maxCostUsd: roleBudget.maxCostUsd }),
              ...(typeof args.timeout === 'number' ? { timeoutMs: args.timeout * 1000 } : {}),
            })
            return { text: response.text, tokens: response.tokens ?? 0, cost: response.cost ?? 0 }
          },
        })
        return {
          output: result,
          content: result.transcript,
          ...(result.status === 'failed' ? { isError: true, error: { code: 'ORCHESTRATION_FAILED', message: result.error ?? 'failed' } } : {}),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'ORCHESTRATION_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  // P4-5：子智能体控制面（list / send / interrupt / report）。
  registry.register({
    name: 'list_agents',
    description:
      '列出当前会话派出的子智能体（默认含全部后代），返回 id / 角色 / 状态 / 是否运行中。用于在派发新任务前了解已有子代理。',
    inputSchema: {
      type: 'object',
      properties: {
        recursive: { type: 'boolean', description: '是否包含后代，默认 true' },
      },
    },
    run: async (args) => {
      const parentSessionId = currentToolSession()
      if (parentSessionId === undefined) {
        return { content: 'list_agents 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const { entries } = subagents.listDescendants(parentSessionId)
      const visible = args.recursive === false ? entries.filter((item) => item.depth === 1) : entries
      return {
        output: { entries: visible },
        content:
          visible.length === 0
            ? '（当前会话没有子智能体）'
            : visible
                .map(
                  (item) =>
                    `[${item.childSessionId}] ${item.label}（${item.status}${item.hasChildren ? '，有子代理' : ''}，深度 ${item.depth}）`,
                )
                .join('\n'),
      }
    },
  })

  registry.register({
    name: 'send_message',
    description:
      '向已有子智能体（或其后代）追加一轮消息，用于追问 / 补充约束 / 让它继续。子智能体必须由当前会话派生。',
    inputSchema: {
      type: 'object',
      properties: {
        childSessionId: { type: 'string', description: '子智能体会话 id（来自 list_agents）' },
        message: { type: 'string', description: '要追加的消息' },
      },
      required: ['childSessionId', 'message'],
    },
    run: async (args) => {
      const parentSessionId = currentToolSession()
      if (parentSessionId === undefined) {
        return { content: 'send_message 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const childSessionId = typeof args.childSessionId === 'string' ? args.childSessionId.trim() : ''
      const message = typeof args.message === 'string' ? args.message.trim() : ''
      if (childSessionId.length === 0 || message.length === 0) {
        return { content: 'send_message 需要 childSessionId 和 message', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'childSessionId/message required' } }
      }
      try {
        const result = subagents.send(parentSessionId, childSessionId, [{ type: 'text', text: message }])
        return { output: result, content: `已向 ${childSessionId} 发送消息（${result.messageId}）` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'SUBAGENT_SEND_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'interrupt_agent',
    description: '中断一个正在运行的子智能体（或其后代）。中断后该子会话停止当前回合。',
    inputSchema: {
      type: 'object',
      properties: {
        childSessionId: { type: 'string', description: '子智能体会话 id（来自 list_agents）' },
      },
      required: ['childSessionId'],
    },
    run: async (args) => {
      const parentSessionId = currentToolSession()
      if (parentSessionId === undefined) {
        return { content: 'interrupt_agent 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const childSessionId = typeof args.childSessionId === 'string' ? args.childSessionId.trim() : ''
      if (childSessionId.length === 0) {
        return { content: 'interrupt_agent 需要 childSessionId', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'childSessionId required' } }
      }
      try {
        const result = subagents.interrupt(parentSessionId, childSessionId)
        return { output: result, content: `已中断子智能体 ${childSessionId}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'SUBAGENT_INTERRUPT_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'report',
    description: '子智能体向父会话报告一段结果。只有在子智能体会话里才有意义；普通会话调用会报错。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要报告的内容' },
      },
      required: ['text'],
    },
    run: async (args) => {
      const sessionId = currentToolSession()
      if (sessionId === undefined) {
        return { content: 'report 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (text.length === 0) {
        return { content: 'report 需要 text', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'text required' } }
      }
      try {
        const result = subagents.report(sessionId, text)
        return { output: result, content: `已报告给父会话 ${result.parentSessionId}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'SUBAGENT_REPORT_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'goal',
    description: '更新当前会话的目标状态：complete（完成并停止自动续跑）、pause（暂停）、resume（继续）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['complete', 'pause', 'resume'] },
        reason: { type: 'string', description: '可选说明' },
      },
      required: ['action'],
    },
    run: async (args) => {
      const sessionId = currentToolSession()
      if (sessionId === undefined) {
        return { content: 'goal 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      const projection = goals.projection(sessionId)
      if (projection === null) {
        return { content: '当前会话没有目标', isError: true, error: { code: 'NO_GOAL', message: 'no goal' } }
      }
      const ref = { id: projection.goal.id, revision: projection.goal.revision }
      try {
        if (args.action === 'complete') goals.complete(sessionId, ref)
        else if (args.action === 'pause') goals.pause(sessionId, ref)
        else goals.resume(sessionId, ref)
        return { output: { action: args.action }, content: `目标已 ${String(args.action)}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'GOAL_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  // JSON 输出模式：OpenAI 兼容协议会带 response_format=json_object。
  registry.register({
    name: 'json_mode',
    description: '切换 JSON 输出模式。开启后模型应只输出合法 JSON；用于需要程序解析的结构化结果。',
    inputSchema: {
      type: 'object',
      properties: {
        active: { type: 'boolean', description: 'true = 开启 JSON 输出；false = 关闭' },
      },
      required: ['active'],
    },
    run: async (args) => {
      const sessionId = currentToolSession()
      if (sessionId === undefined) {
        return { content: 'json_mode 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
      }
      setJsonMode(sessionId, args.active === true)
      return { output: { active: args.active === true }, content: args.active === true ? '已开启 JSON 输出' : '已关闭 JSON 输出' }
    },
  })

  // ---------------------------------------------------------- 办公 / 多模态工具（P7）
  registry.register({
    name: 'document_ingest',
    description: '把 PDF / DOCX / XLSX / PPTX / 文本文件解析成文本并写入知识库，之后可用 memory_search 检索。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        workspace_id: { type: 'string', description: '可选：工作区 id；不传则存全局' },
      },
      required: ['path'],
    },
    run: async (args) => {
      if (memory === undefined) {
        return { content: '记忆服务不可用', isError: true, error: { code: 'MEMORY_UNAVAILABLE', message: 'memory unavailable' } }
      }
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      if (target.trim().length === 0) {
        return { content: 'path 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'path required' } }
      }
      try {
        const result = memory.ingestFile(target, typeof args.workspace_id === 'string' ? args.workspace_id : undefined)
        return { output: result, content: `已解析 ${result.kind}：${result.chunks} 个片段` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'DOCUMENT_INGEST_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'office_write',
    description:
      '生成办公文件：docx（段落 / 标题 / 表格）、csv（二维表）、xlsx（多 sheet 表格）或 pptx（幻灯片）。' +
      'docx 用 paragraphs 数组，每项 { text, heading?, bold?, italic?, size?, color?, align?, list?, spaceBefore?, spaceAfter? }，也可传 { type:"table", headers, rows } 或 { type:"pagebreak" }。' +
      'xlsx 用 sheets 数组，每项 { name, headers?, rows, widths?, freezeHeader? }。' +
      'pptx 用 slides 数组，每项 { title, subtitle?, bullets?, body?, layout?, leftTitle?, left?, rightTitle?, right?, quote?, author?, steps? }；' +
      'layout 可选 cover / section / content / quote / two-col / timeline / compare / closing（默认第一张 cover，其余 content）。' +
      'theme 可选 ' + Object.keys(PPTX_THEMES).join(' / ') + '（默认 dark-tech；培训/宣讲推荐 dark-tech 或 business，学术推荐 academic，创意推荐 gradient）。' +
      'preset 可选 training / pitch / report / academic，按位置自动分配版式。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        format: { type: 'string', enum: ['docx', 'csv', 'xlsx', 'pptx'] },
        theme: { type: 'string', enum: Object.keys(PPTX_THEMES), description: 'pptx 模板（默认 dark-tech）' },
        preset: {
          type: 'string',
          enum: ['training', 'pitch', 'report', 'academic'],
          description: '一键版式预设：按位置自动分配 cover / section / compare / timeline / closing 等版式；显式 layout 优先',
        },
        paragraphs: {
          type: 'array',
          description: 'docx 内容块：段落 / 标题 / 表格 / 分页',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              heading: { type: 'boolean' },
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              size: { type: 'integer', description: '字号（半磅，32 = 16pt）' },
              color: { type: 'string', description: '十六进制颜色（不含 #）' },
              align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
              list: { type: 'string', enum: ['bullet', 'number'] },
              spaceBefore: { type: 'integer' },
              spaceAfter: { type: 'integer' },
              type: { type: 'string', enum: ['table', 'pagebreak'] },
              headers: { type: 'array', items: { type: 'string' } },
              rows: { type: 'array', items: { type: 'array', items: {} } },
            },
            required: ['text'],
          },
        },
        rows: { type: 'array', description: 'csv 二维表', items: { type: 'array', items: {} } },
        sheets: {
          type: 'array',
          description: 'xlsx 工作表',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              headers: { type: 'array', items: { type: 'string' } },
              rows: { type: 'array', items: { type: 'array', items: {} } },
              widths: { type: 'array', items: { type: 'number' } },
              freezeHeader: { type: 'boolean' },
            },
            required: ['name', 'rows'],
          },
        },
        slides: {
          type: 'array',
          description: 'pptx 幻灯片',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              subtitle: { type: 'string' },
              bullets: { type: 'array', items: { type: 'string' } },
              body: { type: 'string' },
              layout: { type: 'string', enum: ['cover', 'section', 'content', 'quote', 'two-col', 'timeline', 'compare', 'table', 'closing'] },
              leftTitle: { type: 'string' },
              left: { type: 'array', items: { type: 'string' } },
              rightTitle: { type: 'string' },
              right: { type: 'array', items: { type: 'string' } },
              quote: { type: 'string' },
              author: { type: 'string' },
              steps: { type: 'array', items: { type: 'string' } },
              table: {
                type: 'object',
                properties: {
                  headers: { type: 'array', items: { type: 'string' } },
                  rows: { type: 'array', items: { type: 'array', items: {} } },
                },
              },
            },
            required: ['title'],
          },
        },
      },
      required: ['path', 'format'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      const format =
        args.format === 'csv' ? 'csv' : args.format === 'pptx' ? 'pptx' : args.format === 'xlsx' ? 'xlsx' : 'docx'
      try {
        if (format === 'docx') {
          const paragraphs = Array.isArray(args.paragraphs)
            ? args.paragraphs
                .filter((item): item is Record<string, unknown> => {
                  return item !== null && typeof item === 'object'
                })
                .map((item) => {
                  const text = typeof item.text === 'string' ? item.text : ''
                  const type = item.type === 'table' ? 'table' : item.type === 'pagebreak' ? 'pagebreak' : undefined
                  if (type === 'pagebreak') return { type: 'pagebreak' as const }
                  if (type === 'table') {
                    return {
                      type: 'table' as const,
                      headers: Array.isArray(item.headers) ? item.headers.map((value) => String(value ?? '')) : [],
                      rows: Array.isArray(item.rows)
                        ? item.rows.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : [String(row ?? '')]))
                        : [],
                    }
                  }
                  const align = item.align === 'center' || item.align === 'right' || item.align === 'justify' ? item.align : undefined
                  const list = item.list === 'bullet' || item.list === 'number' ? item.list : undefined
                  return {
                    text,
                    ...(item.heading === true ? { heading: true } : {}),
                    ...(item.bold === true ? { bold: true } : {}),
                    ...(item.italic === true ? { italic: true } : {}),
                    ...(typeof item.size === 'number' ? { size: item.size } : {}),
                    ...(typeof item.color === 'string' ? { color: item.color } : {}),
                    ...(align === undefined ? {} : { align }),
                    ...(list === undefined ? {} : { list }),
                    ...(typeof item.spaceBefore === 'number' ? { spaceBefore: item.spaceBefore } : {}),
                    ...(typeof item.spaceAfter === 'number' ? { spaceAfter: item.spaceAfter } : {}),
                  }
                })
            : []
          writeDocx(target, paragraphs)
          return { output: { path: target, format, paragraphs: paragraphs.length }, content: `已生成 DOCX：${target}` }
        }
        if (format === 'xlsx') {
          const sheets: XlsxSheet[] = Array.isArray(args.sheets)
            ? args.sheets
                .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
                .map((item, index) => ({
                  name: typeof item.name === 'string' && item.name.length > 0 ? item.name : `Sheet${index + 1}`,
                  ...(Array.isArray(item.headers) ? { headers: item.headers.map((value) => String(value ?? '')) } : {}),
                  rows: Array.isArray(item.rows)
                    ? item.rows.map((row) => (Array.isArray(row) ? row.map((cell) => (typeof cell === 'number' ? cell : String(cell ?? ''))) : [String(row ?? '')]))
                    : [],
                  ...(Array.isArray(item.widths)
                    ? { widths: item.widths.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)) }
                    : {}),
                  ...(item.freezeHeader === false ? { freezeHeader: false } : {}),
                }))
            : []
          if (sheets.length === 0) {
            return { content: 'sheets 不能为空（xlsx 至少需要一个工作表）', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'sheets required' } }
          }
          writeXlsx(target, sheets)
          return {
            output: { path: target, format, sheets: sheets.length, rows: sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0) },
            content: `已生成 XLSX：${target}（${sheets.length} 个工作表）`,
          }
        }
        if (format === 'pptx') {
          const slides = Array.isArray(args.slides)
            ? args.slides
                .filter((item): item is Record<string, unknown> => {
                  return item !== null && typeof item === 'object' && typeof (item as { title?: unknown }).title === 'string'
                })
                .map((item) => {
                  const strings = (key: string): string[] | undefined =>
                    Array.isArray(item[key])
                      ? (item[key] as unknown[]).filter((value): value is string => typeof value === 'string')
                      : undefined
                  const text = (key: string): string | undefined =>
                    typeof item[key] === 'string' ? (item[key] as string) : undefined
                  const layout = text('layout')
                  return {
                    title: item.title as string,
                    ...(text('subtitle') === undefined ? {} : { subtitle: text('subtitle')! }),
                    ...(strings('bullets') === undefined ? {} : { bullets: strings('bullets')! }),
                    ...(text('body') === undefined ? {} : { body: text('body')! }),
                    ...(layout === undefined ? {} : { layout: layout as PptxSlide['layout'] }),
                    ...(text('leftTitle') === undefined ? {} : { leftTitle: text('leftTitle')! }),
                    ...(strings('left') === undefined ? {} : { left: strings('left')! }),
                    ...(text('rightTitle') === undefined ? {} : { rightTitle: text('rightTitle')! }),
                    ...(strings('right') === undefined ? {} : { right: strings('right')! }),
                    ...(text('quote') === undefined ? {} : { quote: text('quote')! }),
                    ...(text('author') === undefined ? {} : { author: text('author')! }),
                    ...(strings('steps') === undefined ? {} : { steps: strings('steps')! }),
                    ...(item.table !== null && typeof item.table === 'object'
                      ? {
                          table: {
                            headers: Array.isArray((item.table as Record<string, unknown>).headers)
                              ? ((item.table as Record<string, unknown>).headers as unknown[]).map((value) => String(value ?? ''))
                              : [],
                            rows: Array.isArray((item.table as Record<string, unknown>).rows)
                              ? ((item.table as Record<string, unknown>).rows as unknown[]).map((row) =>
                                  Array.isArray(row) ? row.map((cell) => (typeof cell === 'number' ? cell : String(cell ?? ''))) : [String(row ?? '')],
                                )
                              : [],
                          },
                        }
                      : {}),
                  }
                })
            : []
          if (slides.length === 0) {
            return { content: 'slides 不能为空（pptx 至少需要一张幻灯片）', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'slides required' } }
          }
          const theme = typeof args.theme === 'string' && args.theme in PPTX_THEMES ? (args.theme as keyof typeof PPTX_THEMES) : 'dark-tech'
          const preset =
            args.preset === 'training' || args.preset === 'pitch' || args.preset === 'report' || args.preset === 'academic'
              ? (args.preset as PptxPreset)
              : undefined
          writePptx(target, slides, theme, preset)
          return {
            output: { path: target, format, slides: slides.length, theme, ...(preset === undefined ? {} : { preset }) },
            content: `已生成 PPTX：${target}（${slides.length} 页，模板 ${PPTX_THEMES[theme].name}${preset === undefined ? '' : `，预设 ${preset}`}）`,
          }
        }
        const rows = Array.isArray(args.rows)
          ? args.rows.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : [String(row ?? '')]))
          : []
        writeCsv(target, rows)
        return { output: { path: target, format, rows: rows.length }, content: `已生成 CSV：${target}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'OFFICE_WRITE_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'chart_svg',
    description: '生成柱状图 / 折线图的 SVG 文件。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        type: { type: 'string', enum: ['bar', 'line'] },
        title: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        values: { type: 'array', items: { type: 'number' } },
      },
      required: ['path', 'labels', 'values'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      const labels = Array.isArray(args.labels) ? args.labels.map((item) => String(item)) : []
      const values = Array.isArray(args.values) ? args.values.map((item) => Number(item)).filter((item) => Number.isFinite(item)) : []
      if (labels.length === 0 || values.length === 0) {
        return { content: 'labels / values 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'labels/values required' } }
      }
      try {
        const svg = chartSvg({
          type: args.type === 'line' ? 'line' : 'bar',
          title: typeof args.title === 'string' ? args.title : '图表',
          labels,
          values,
        })
        writeSvg(target, svg)
        return { output: { path: target, type: args.type === 'line' ? 'line' : 'bar' }, content: `已生成图表：${target}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'CHART_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'notebook_exec',
    description:
      '执行 Python / Node 代码，返回 stdout / stderr / 退出码。默认在 <dataDir>/notebook 临时目录运行；' +
      '传 cwd（相对工作区根）可在工作区内运行，脚本里写出的文件会直接落到工作区。',
    inputSchema: {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['python', 'node'] },
        code: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000 },
        cwd: { type: 'string', description: '可选：工作目录，相对工作区根；不传用临时目录' },
      },
      required: ['language', 'code'],
    },
    run: async (args) => {
      const language = args.language === 'node' ? 'node' : 'python'
      const code = typeof args.code === 'string' ? args.code : ''
      if (code.trim().length === 0) {
        return { content: 'code 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'code required' } }
      }
      try {
        const cwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0 ? registry.resolvePath(args.cwd) : undefined
        const result = await runNotebook({
          language,
          code,
          sessionId: currentToolSession() ?? '',
          workspaceRoot: registry.workspaceRoot(),
          ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
          ...(cwd === undefined ? {} : { cwd }),
        })
        return {
          output: result,
          content: `退出码 ${result.exitCode ?? 'null'}${result.timedOut ? '（超时）' : ''}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
          ...(result.exitCode !== 0 || result.timedOut
            ? { isError: true, error: { code: 'NOTEBOOK_FAILED', message: result.stderr.slice(0, 300) } }
            : {}),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'NOTEBOOK_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'ocr',
    description: '用系统 tesseract 识别图片文字（需要本机安装 tesseract）。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      if (target.trim().length === 0) {
        return { content: 'path 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'path required' } }
      }
      const result = await runOcr(target)
      return {
        output: result,
        content: result.available
          ? result.text
          : `OCR 不可用：${result.error ?? ''}；可改用 view_image 让视觉模型直接看图`,
        ...(result.available ? {} : { isError: true, error: { code: 'OCR_UNAVAILABLE', message: result.error ?? 'tesseract unavailable' } }),
      }
    },
  })

  registry.register({
    name: 'calendar_add',
    description: '把事件追加到 ICS 日历文件（可被 Outlook / 系统日历导入）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        title: { type: 'string' },
        start: { type: 'string', description: 'ISO 时间' },
        end: { type: 'string', description: 'ISO 时间' },
        description: { type: 'string' },
        location: { type: 'string' },
      },
      required: ['path', 'title', 'start', 'end'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      const title = typeof args.title === 'string' ? args.title : ''
      const start = typeof args.start === 'string' ? args.start : ''
      const end = typeof args.end === 'string' ? args.end : ''
      if (target.length === 0 || title.length === 0 || start.length === 0 || end.length === 0) {
        return { content: 'path / title / start / end 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'required' } }
      }
      try {
        appendIcs(target, {
          title,
          start,
          end,
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.location === 'string' ? { location: args.location } : {}),
        })
        return { output: { path: target }, content: `已写入日历：${target}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'CALENDAR_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'email_draft',
    description: '生成 .eml 邮件草稿（不发送）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        to: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
        cc: { type: 'string' },
      },
      required: ['path', 'to', 'subject', 'body'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      const to = typeof args.to === 'string' ? args.to : ''
      const subject = typeof args.subject === 'string' ? args.subject : ''
      const body = typeof args.body === 'string' ? args.body : ''
      if (target.length === 0 || to.length === 0 || subject.length === 0 || body.length === 0) {
        return { content: 'path / to / subject / body 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'required' } }
      }
      try {
        writeEml(target, { to, subject, body, ...(typeof args.cc === 'string' ? { cc: args.cc } : {}) })
        return { output: { path: target }, content: `已生成邮件草稿：${target}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'EMAIL_DRAFT_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'image_svg',
    description: '生成简单 SVG 图片（矩形 / 圆 / 文本 / 线条）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        width: { type: 'integer', minimum: 16, maximum: 4096 },
        height: { type: 'integer', minimum: 16, maximum: 4096 },
        elements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['rect', 'circle', 'text', 'line'] },
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              r: { type: 'number' },
              x2: { type: 'number' },
              y2: { type: 'number' },
              text: { type: 'string' },
              fill: { type: 'string' },
              stroke: { type: 'string' },
            },
            required: ['type'],
          },
        },
      },
      required: ['path', 'elements'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      const width = typeof args.width === 'number' ? args.width : 800
      const height = typeof args.height === 'number' ? args.height : 600
      const elements = Array.isArray(args.elements) ? args.elements : []
      if (elements.length === 0) {
        return { content: 'elements 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'elements required' } }
      }
      const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`, `<rect width="${width}" height="${height}" fill="#fff"/>`]
      for (const raw of elements) {
        if (raw === null || typeof raw !== 'object') continue
        const item = raw as Record<string, unknown>
        const fill = typeof item.fill === 'string' ? item.fill : '#4f7cff'
        const stroke = typeof item.stroke === 'string' ? item.stroke : 'none'
        if (item.type === 'rect') {
          parts.push(`<rect x="${Number(item.x ?? 0)}" y="${Number(item.y ?? 0)}" width="${Number(item.width ?? 10)}" height="${Number(item.height ?? 10)}" fill="${fill}" stroke="${stroke}"/>`)
        } else if (item.type === 'circle') {
          parts.push(`<circle cx="${Number(item.x ?? 0)}" cy="${Number(item.y ?? 0)}" r="${Number(item.r ?? 10)}" fill="${fill}" stroke="${stroke}"/>`)
        } else if (item.type === 'line') {
          parts.push(`<line x1="${Number(item.x ?? 0)}" y1="${Number(item.y ?? 0)}" x2="${Number(item.x2 ?? 0)}" y2="${Number(item.y2 ?? 0)}" stroke="${fill}" stroke-width="2"/>`)
        } else if (item.type === 'text') {
          parts.push(`<text x="${Number(item.x ?? 0)}" y="${Number(item.y ?? 0)}" font-family="sans-serif" font-size="16" fill="${fill}">${String(item.text ?? '').replace(/[<&]/g, '')}</text>`)
        }
      }
      parts.push('</svg>')
      try {
        writeSvg(target, parts.join('\n'))
        return { output: { path: target }, content: `已生成 SVG：${target}` }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'IMAGE_SVG_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'clipboard_read',
    description: '读取 Windows 剪贴板文本（仅 Windows）。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const result = await readClipboard()
      return {
        output: result,
        content: result.ok ? result.text : `剪贴板不可用：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'CLIPBOARD_UNAVAILABLE', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'clipboard_write',
    description: '把文本写入 Windows 剪贴板（仅 Windows）。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    run: async (args) => {
      const text = typeof args.text === 'string' ? args.text : ''
      if (text.length === 0) {
        return { content: 'text 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'text required' } }
      }
      const result = await writeClipboard(text)
      return {
        output: result,
        content: result.ok ? '已写入剪贴板' : `剪贴板不可用：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'CLIPBOARD_UNAVAILABLE', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'screenshot',
    description: '截取 Windows 主屏幕并保存为 PNG（仅 Windows）。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: '输出 PNG 路径' } },
      required: ['path'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      if (target.trim().length === 0) {
        return { content: 'path 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'path required' } }
      }
      const result = await captureScreen(target)
      if (!result.ok) {
        return { content: `截图失败：${result.error ?? ''}`, isError: true, error: { code: 'SCREENSHOT_FAILED', message: result.error ?? '' } }
      }
      // P2-34：之前只返回路径，模型看不到截图。读成图像块回灌（与 view_image 同一路径）。
      try {
        const data = fs.readFileSync(target).toString('base64')
        return {
          output: result,
          content: `已截图：${target}`,
          image: { data, mimeType: 'image/png' },
        }
      } catch {
        return { output: result, content: `已截图：${target}` }
      }
    },
  })
  startupProfiler.mark('tools:half')

  registry.register({
    name: 'browser_open',
    description: '用系统默认浏览器打开一个 http(s) URL（最小版浏览器自动化）。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    run: async (args) => {
      const url = typeof args.url === 'string' ? args.url : ''
      const result = openBrowser(url)
      return {
        output: result,
        content: result.ok ? `已打开浏览器：${url}` : `打开失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'BROWSER_OPEN_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'im_send',
    description: '向飞书 / 钉钉 / 企微等 IM webhook 发送一条文本消息。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'webhook URL' },
        text: { type: 'string', description: '消息文本' },
      },
      required: ['url', 'text'],
    },
    run: async (args) => {
      const url = typeof args.url === 'string' ? args.url : ''
      const text = typeof args.text === 'string' ? args.text : ''
      if (url.length === 0 || text.length === 0) {
        return { content: 'url / text 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'required' } }
      }
      const result = await sendImWebhook(url, text)
      return {
        output: result,
        content: result.ok ? '已发送 IM 消息' : `发送失败：${result.error ?? `HTTP ${result.status ?? ''}`}`,
        ...(result.ok ? {} : { isError: true, error: { code: result.code ?? 'IM_SEND_FAILED', message: result.error ?? 'failed' } }),
      }
    },
  })

  registry.register({
    name: 'mouse_click',
    description: '在屏幕坐标 (x, y) 模拟鼠标左键点击（仅 Windows）。',
    inputSchema: {
      type: 'object',
      properties: { x: { type: 'number' }, y: { type: 'number' } },
      required: ['x', 'y'],
    },
    run: async (args) => {
      const x = Number(args.x)
      const y = Number(args.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { content: 'x / y 必须是数字', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'x/y required' } }
      }
      const result = await mouseClick(x, y)
      return {
        output: result,
        content: result.ok ? `已点击 (${x}, ${y})` : `点击失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'MOUSE_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'type_text',
    description: '向当前焦点窗口模拟键盘输入文本（仅 Windows）。',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    run: async (args) => {
      const text = typeof args.text === 'string' ? args.text : ''
      if (text.length === 0) {
        return { content: 'text 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'text required' } }
      }
      const result = await typeText(text)
      return {
        output: result,
        content: result.ok ? '已输入文本' : `输入失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'TYPE_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'key_press',
    description: '模拟单个按键，如 {ENTER} / {TAB} / {ESC}（仅 Windows）。',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
    run: async (args) => {
      const key = typeof args.key === 'string' ? args.key : ''
      const result = await pressKey(key)
      return {
        output: result,
        content: result.ok ? `已按键：${key}` : `按键失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'KEY_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'sheet_calc',
    description: '读取 CSV，求值公式（SUM/AVG/MIN/MAX/COUNT/IF/ROUND/ABS/四则运算），写回计算结果 CSV。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '输入 CSV 路径' },
        output: { type: 'string', description: '可选：输出 CSV 路径；默认覆盖输入' },
      },
      required: ['path'],
    },
    run: async (args) => {
      const target = registry.resolvePath(typeof args.path === 'string' ? args.path : '')
      const output = typeof args.output === 'string' && args.output.length > 0 ? registry.resolvePath(args.output) : target
      if (target.length === 0) {
        return { content: 'path 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'path required' } }
      }
      try {
        const text = fs.readFileSync(target, 'utf8')
        const result = evaluateSheet(parseCsv(text))
        fs.mkdirSync(path.dirname(output), { recursive: true })
        fs.writeFileSync(output, sheetToCsv(result.grid), 'utf8')
        return {
          output: result,
          content: `已求值 ${result.formulas} 个公式，写入 ${output}${result.errors.length > 0 ? `；${result.errors.length} 个错误：${result.errors.map((item) => `${item.cell}=${item.error}`).join(', ')}` : ''}`,
          ...(result.errors.length > 0 ? { isError: true, error: { code: 'SHEET_FORMULA_ERROR', message: result.errors[0]?.error ?? '' } } : {}),
        }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'SHEET_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'tts',
    description: '用 Windows SAPI 朗读文本（仅 Windows）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        rate: { type: 'integer', minimum: -10, maximum: 10 },
        volume: { type: 'integer', minimum: 0, maximum: 100 },
      },
      required: ['text'],
    },
    run: async (args) => {
      const text = typeof args.text === 'string' ? args.text : ''
      const result = await speak(text, {
        ...(typeof args.rate === 'number' ? { rate: args.rate } : {}),
        ...(typeof args.volume === 'number' ? { volume: args.volume } : {}),
      })
      return {
        output: result,
        content: result.ok ? '已开始朗读' : `朗读失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'TTS_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'browser_cdp',
    description: '驱动 Chrome / Edge：open（打开 URL）、click（点击坐标）、type（输入文本）、eval（执行 JS）、text（读取页面文本）、close。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'click', 'type', 'eval', 'text', 'close'] },
        url: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        text: { type: 'string' },
        expression: { type: 'string' },
      },
      required: ['action'],
    },
    run: async (args) => {
      const action = typeof args.action === 'string' ? args.action : ''
      try {
        if (action === 'close') {
          closeBrowser()
          return { output: { closed: true }, content: '已关闭浏览器' }
        }
        const result = await withBrowser(async (browser) => {
          if (action === 'open') {
            await browser.navigate(String(args.url ?? ''))
            return { url: String(args.url ?? '') }
          }
          if (action === 'click') {
            await browser.click(Number(args.x ?? 0), Number(args.y ?? 0))
            return { clicked: [Number(args.x ?? 0), Number(args.y ?? 0)] }
          }
          if (action === 'type') {
            await browser.typeText(String(args.text ?? ''))
            return { typed: String(args.text ?? '').length }
          }
          if (action === 'eval') {
            return { value: await browser.evaluate(String(args.expression ?? '')) }
          }
          if (action === 'text') {
            return { text: await browser.pageText() }
          }
          throw new Error(`unknown action: ${action}`)
        })
        return { output: result, content: JSON.stringify(result).slice(0, 4_000) }
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'BROWSER_CDP_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  registry.register({
    name: 'window_list',
    description: '列出当前 Windows 可见窗口（标题 / PID / 位置 / 大小）。',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const result = await listWindows()
      return {
        output: result,
        content: result.ok ? JSON.stringify(result.windows) : `枚举失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'WINDOW_LIST_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'window_click',
    description: '按窗口标题激活并点击窗口中心（仅 Windows）。',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    },
    run: async (args) => {
      const title = typeof args.title === 'string' ? args.title : ''
      const result = await clickWindow(title)
      return {
        output: result,
        content: result.ok ? `已点击窗口：${title}` : `点击失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'WINDOW_CLICK_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'screen_record',
    description: '按 fps 截取屏幕帧到目录（仅 Windows），返回帧数。',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string' },
        duration_ms: { type: 'integer', minimum: 500, maximum: 300_000 },
        fps: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['dir'],
    },
    run: async (args) => {
      const dir = typeof args.dir === 'string' ? args.dir : ''
      const result = await recordScreen(dir, typeof args.duration_ms === 'number' ? args.duration_ms : 5_000, typeof args.fps === 'number' ? args.fps : 2)
      return {
        output: result,
        content: result.ok ? `已录制 ${result.frames} 帧到 ${dir}` : `录制失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'SCREEN_RECORD_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'image_generate',
    description: '调用文生图 API 生成图片（需要 WEXORA_IMAGE_API_KEY / OPENAI_API_KEY）。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        path: { type: 'string' },
        model: { type: 'string' },
        size: { type: 'string' },
      },
      required: ['prompt', 'path'],
    },
    run: async (args) => {
      const result = await generateImage({
        prompt: typeof args.prompt === 'string' ? args.prompt : '',
        path: registry.resolvePath(typeof args.path === 'string' ? args.path : ''),
        ...(typeof args.model === 'string' ? { model: args.model } : {}),
        ...(typeof args.size === 'string' ? { size: args.size } : {}),
      })
      return {
        output: result,
        content: result.ok ? `已生成图片：${result.path}` : `生成失败：${result.error ?? ''}`,
        ...(result.ok ? {} : { isError: true, error: { code: 'IMAGE_GENERATE_FAILED', message: result.error ?? '' } }),
      }
    },
  })

  registry.register({
    name: 'ssh_tunnel',
    description: '建立 / 关闭 / 列出 SSH 端口转发（open / close / list）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'close', 'list'] },
        host: { type: 'string' },
        port: { type: 'number' },
        user: { type: 'string' },
        local_port: { type: 'number' },
        id: { type: 'string' },
      },
      required: ['action'],
    },
    run: async (args) => {
      const action = typeof args.action === 'string' ? args.action : ''
      try {
        if (action === 'list') return { output: listTunnels(), content: JSON.stringify(listTunnels()) }
        if (action === 'close') {
          const removed = closeTunnel(String(args.id ?? ''))
          return { output: { removed }, content: removed ? '已关闭隧道' : '隧道不存在' }
        }
        if (action === 'open') {
          const tunnel = await openTunnel({
            host: String(args.host ?? ''),
            port: Number(args.port ?? 0),
            ...(typeof args.user === 'string' ? { user: args.user } : {}),
            ...(typeof args.local_port === 'number' ? { localPort: args.local_port } : {}),
          })
          return { output: tunnel, content: `隧道已建立：127.0.0.1:${tunnel.localPort} -> ${tunnel.host}:${tunnel.port}` }
        }
        return { content: `unknown action: ${action}`, isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'action' } }
      } catch (error) {
        const code = error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'SSH_TUNNEL_FAILED'
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code, message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })
  startupProfiler.mark('tools:ssh-tunnel')

  // 五大核心能力增强：覆盖旧最小实现并注册 design_render / computer_use（含权限、超时与图像回传）。
  registerEnhancedCapabilityTools({
    registry,
    llm,
    credentials,
    settingsValue: (ns) => settings.value(ns),
  })
  startupProfiler.mark('tools:capabilities-enhanced')

  // ---------------------------------------------------------- 供应链 advisory
  // P2-4：SBOM / 漏洞扫描 / 供应链告警。插件市场已移除，这里只保留
  // advisory 库同步能力（`advisory.sync` / `advisory.status`）。
  const sbomService = new SbomService()
  // P5-9：advisory 企业镜像自动同步（配置 WEXORA_ADVISORY_MIRROR 才启动）。
  const advisorySync = new AdvisorySyncService({
    onSynced: (rows) => sbomService.setAdvisories(rows),
  })
  advisorySync.start()

  // ---------------------------------------------------------- 新域服务（可选模块）
  // 先装载类：memory 必须早于 SessionService 构造（它的提示注入回调要进
  // enhancements）；plans / tasks 无依赖，随后构造即可。
  const serviceCtors = await loadOptionalServiceCtors()
  startupProfiler.mark('service-ctors:loaded')

  let sessionsRef: SessionService | undefined
  const llmMemoryInflight = new Set<string>()
  let presetGovernanceRef: PresetGovernanceService | undefined
  let botsRef: BotService | undefined
  let connectorsRef: BotConnectorService | undefined

  const memory =
    serviceCtors.memory === undefined ? undefined : new serviceCtors.memory()

  // memory.remember：让智能体在长任务中主动沉淀决策/事实。scope 默认随当前
  // 会话（通过 ALS 的 sessionId），避免模型写出全局孤儿记忆。
  if (memory !== undefined) {
    registry.register({
      name: 'memory_remember',
      description: '把一条重要的决策/事实写入长期记忆，供后续会话召回。只在确有长期价值时使用。',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['text'],
      },
      run: async (args) => {
        const text = typeof args.text === 'string' ? args.text.trim() : ''
        if (text.length === 0) return { content: '记忆内容不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'text required' } }
        // P1-14：用工具所属会话（之前用问答 ALS，工具调用时拿不到会话），
        // 并按会话所在工作区落 scope，不再一律写 global。
        const sessionId = currentToolSession()
        const workspaceId = sessionId === undefined ? undefined : sessionsRef?.workspaceOf(sessionId)
        const scope = workspaceId === undefined || workspaceId.length === 0 ? 'global' : 'workspace'
        const fact = memory.remember({
          text,
          scope,
          ...(scope === 'workspace' ? { scopeId: workspaceId } : {}),
          tags: Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === 'string') : [],
          source: sessionId === undefined ? 'agent' : `agent:${sessionId}`,
        })
        return { output: { id: fact.id }, content: `已记住：${text.slice(0, 120)}` }
      },
    })

    registry.register({
      name: 'memory_forget',
      description: '删除一条长期记忆（按 id）。写错或过时的记忆用它清理。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: '记忆 id' } },
        required: ['id'],
      },
      run: async (args) => {
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (id.length === 0) return { content: 'id 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'id required' } }
        try {
          memory.forget(id)
          return { content: `已忘记记忆 ${id}` }
        } catch (error) {
          return { content: error instanceof Error ? error.message : String(error), isError: true, error: { code: 'MEMORY_NOT_FOUND', message: String(error) } }
        }
      },
    })

    registry.register({
      name: 'memory_search',
      description: '检索长期记忆（按关键词 / 语义相关性）。用于确认「之前是否记过某件事」。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '查询文本' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回几条，默认 10' },
        },
        required: ['query'],
      },
      run: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        if (query.length === 0) return { content: 'query 不能为空', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'query required' } }
        const sessionId = currentToolSession()
        const workspaceId = sessionId === undefined ? undefined : sessionsRef?.workspaceOf(sessionId)
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 10
        const result = memory.retrieve({
          text: query,
          limit,
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(sessionId === undefined ? {} : { sessionId }),
        })
        return {
          output: {
            facts: result.facts.map((fact: { id: string; text: string; scope: string; tags: string[] }) => ({
              id: fact.id,
              text: fact.text,
              scope: fact.scope,
              tags: fact.tags,
            })),
            score: result.score,
          },
          content:
            result.facts.length === 0
              ? '（没有匹配的记忆）'
              : result.facts.map((fact: { id: string; text: string }) => `- ${fact.text} [${fact.id}]`).join('\n'),
        }
      },
    })
  }

  // ---------------------------------------------------------- git 安全网（P0-3）
  // 之前 agent 改坏了代码只能靠编辑器撤销或备份还原。这里补上最小可用的一套：
  // 只读的 status / diff / log，需审批的 commit / restore，以及回合快照。
  // 全部走 `execFile` + 参数数组，不拼 shell 字符串。
  const gitFailure = (code: string, message: string): { content: string; isError: true; error: { code: string; message: string } } => ({
    content: message,
    isError: true,
    error: { code, message },
  })

  const gitRun = async <T>(fn: () => Promise<T>): Promise<T | { content: string; isError: true; error: { code: string; message: string } }> => {
    try {
      return await fn()
    } catch (error) {
      const code = error instanceof gitService.GitError ? 'GIT_FAILED' : 'GIT_UNAVAILABLE'
      return gitFailure(code, error instanceof Error ? error.message : String(error))
    }
  }

  registry.register({
    name: 'git_status',
    description: '查看工作区的 git 状态：当前分支、与上游的领先/落后、改动文件列表（含未跟踪）。只读，不需要审批。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const cwd = registry.workspaceRoot()
      if (!(await gitService.isGitRepo(cwd))) return gitFailure('NOT_A_GIT_REPO', '当前工作区不是 git 仓库')
      const result = await gitRun(() => gitService.status(cwd))
      if ('isError' in result) return result
      const lines = result.entries.map((entry) => `${entry.code} ${entry.path}`)
      return {
        output: result,
        content: result.dirty ? lines.join('\n') : '（工作区干净）',
      }
    },
  })

  registry.register({
    name: 'git_diff',
    description:
      '查看 git 差异（unified diff）。参数 path 可选，限定单个文件；staged 为 true 时看已暂存的差异；ref 可指定比较的提交。只读，不需要审批。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '限定文件（相对工作区根）' },
        staged: { type: 'boolean', description: '看已暂存的差异' },
        ref: { type: 'string', description: '与某个提交比较' },
        context: { type: 'number', description: '上下文行数，默认 3' },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const cwd = registry.workspaceRoot()
      if (!(await gitService.isGitRepo(cwd))) return gitFailure('NOT_A_GIT_REPO', '当前工作区不是 git 仓库')
      const paths: string[] = []
      if (typeof args.path === 'string' && args.path.trim().length > 0) {
        registry.resolvePath(args.path) // 越界校验
        paths.push(args.path.trim())
      }
      const result = await gitRun(() =>
        gitService.diff({
          cwd,
          ...(args.staged === true ? { staged: true } : {}),
          ...(typeof args.ref === 'string' && args.ref.trim().length > 0 ? { ref: args.ref.trim() } : {}),
          ...(typeof args.context === 'number' ? { context: args.context } : {}),
          ...(paths.length === 0 ? {} : { paths }),
        }),
      )
      if (typeof result !== 'string') return result
      return {
        output: { diff: result, changed: result.length > 0 },
        content: result.length === 0 ? '（没有差异）' : result,
      }
    },
  })

  registry.register({
    name: 'git_log',
    description: '查看 git 提交历史（最近 limit 条，默认 20）。只读，不需要审批。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '条数，默认 20，上限 500' } },
      additionalProperties: false,
    },
    run: async (args) => {
      const cwd = registry.workspaceRoot()
      if (!(await gitService.isGitRepo(cwd))) return gitFailure('NOT_A_GIT_REPO', '当前工作区不是 git 仓库')
      const limit = typeof args.limit === 'number' ? args.limit : 20
      const result = await gitRun(() => gitService.log(cwd, limit))
      if ('isError' in result) return result
      const lines = result.map((entry) => `${entry.shortHash} ${entry.subject} (${entry.author})`)
      return { output: { entries: result }, content: lines.join('\n') || '（没有提交）' }
    },
  })

  registry.register({
    name: 'git_checkpoint',
    description:
      '给当前 HEAD 打一个回合快照（只写 refs/wexora/checkpoints/<label>，不改工作区、不产生提交）。' +
      '之后可以用 git_restore 回到这个快照。label 缺省为 checkpoint-<时间戳>。',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string', description: '快照名' } },
      additionalProperties: false,
    },
    run: async (args) => {
      const cwd = registry.workspaceRoot()
      if (!(await gitService.isGitRepo(cwd))) return gitFailure('NOT_A_GIT_REPO', '当前工作区不是 git 仓库')
      if (!(await gitService.hasCommits(cwd))) return gitFailure('GIT_NO_COMMITS', '仓库还没有任何提交，无法打快照')
      const label =
        typeof args.label === 'string' && args.label.trim().length > 0
          ? args.label.trim().replace(/[^A-Za-z0-9._-]+/g, '-')
          : `checkpoint-${Date.now()}`
      const result = await gitRun(() => gitService.checkpoint(cwd, label))
      if ('isError' in result) return result
      return { output: result, content: `已记录快照 ${result.ref} → ${result.hash.slice(0, 8)}` }
    },
  })

  registry.register({
    name: 'git_commit',
    description:
      '把工作区改动提交到当前分支。message 必填；paths 可选，不传则提交全部改动（git add -A）。' +
      '这是写操作，需要人工审批。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '提交信息' },
        paths: { type: 'array', items: { type: 'string' }, description: '只提交这些文件（相对工作区根）' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    run: async (args) => {
      const cwd = registry.workspaceRoot()
      if (!(await gitService.isGitRepo(cwd))) return gitFailure('NOT_A_GIT_REPO', '当前工作区不是 git 仓库')
      const message = typeof args.message === 'string' ? args.message.trim() : ''
      if (message.length === 0) return gitFailure('INVALID_TOOL_ARGS', 'message 不能为空')
      const paths: string[] = []
      if (Array.isArray(args.paths)) {
        for (const item of args.paths) {
          if (typeof item !== 'string' || item.trim().length === 0) continue
          registry.resolvePath(item)
          paths.push(item.trim())
        }
      }
      const result = await gitRun(() => gitService.commit(cwd, message, paths.length === 0 ? undefined : paths))
      if ('isError' in result) return result
      return { output: result, content: `已提交 ${result.hash}：${result.summary}` }
    },
  })

  registry.register({
    name: 'git_restore',
    description:
      '把工作区文件恢复到某个提交（默认 HEAD）。默认只恢复已跟踪文件；' +
      'clean_untracked=true 时同时删除这些路径下的未跟踪文件（git clean -fd）。' +
      '这是写操作，需要人工审批。',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: '要恢复的文件（相对工作区根）' },
        ref: { type: 'string', description: '目标提交，默认 HEAD' },
        clean_untracked: { type: 'boolean', description: '同时删除未跟踪文件，默认 false' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    run: async (args) => {
      const cwd = registry.workspaceRoot()
      if (!(await gitService.isGitRepo(cwd))) return gitFailure('NOT_A_GIT_REPO', '当前工作区不是 git 仓库')
      const paths: string[] = []
      if (Array.isArray(args.paths)) {
        for (const item of args.paths) {
          if (typeof item !== 'string' || item.trim().length === 0) continue
          registry.resolvePath(item)
          paths.push(item.trim())
        }
      }
      if (paths.length === 0) return gitFailure('INVALID_TOOL_ARGS', 'paths 不能为空')
      const ref = typeof args.ref === 'string' && args.ref.trim().length > 0 ? args.ref.trim() : 'HEAD'
      const result = await gitRun(() =>
        gitService.restore(cwd, paths, ref, { cleanUntracked: args.clean_untracked === true }),
      )
      if ('isError' in result) return result
      return {
        output: result,
        content:
          `已恢复 ${result.restored.length} 个文件到 ${ref}` +
          (result.cleaned.length === 0 ? '' : `；清理 ${result.cleaned.length} 个未跟踪文件`),
      }
    },
  })

  registry.register({
    name: 'git_merge_worktree',
    description:
      '把子智能体 worktree 的改动合并回主工作区。path 是 worktree 目录（由 task 工具的 isolation:"worktree" 创建）。' +
      'worktree 里有未提交改动会先提交；冲突时回滚合并并返回冲突文件列表。这是写操作，需要人工审批。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'worktree 目录' } },
      required: ['path'],
      additionalProperties: false,
    },
    run: async (args) => {
      const cwd = registry.workspaceRoot()
      const target = typeof args.path === 'string' ? args.path.trim() : ''
      if (target.length === 0) return gitFailure('INVALID_TOOL_ARGS', 'path 不能为空')
      // worktree 在 dataDir 下，不在工作区内；只允许 dataDir 下的 worktree 目录。
      const allowedRoots = [
        path.join(dataDir(), 'subagent-worktrees'),
        path.join(dataDir(), 'bots'),
      ]
      const resolved = path.resolve(target)
      const allowed = allowedRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))
      if (!allowed) return gitFailure('PATH_OUT_OF_BOUNDS', `只允许合并 dataDir 下的 worktree：${target}`)
      const result = await gitRun(() => Promise.resolve(worktreeService.mergeWorktree(cwd, resolved)))
      if ('isError' in result) return result
      if (!result.ok) {
        return {
          content: `合并失败：${result.reason ?? '未知原因'}${result.conflicts === undefined ? '' : `\n冲突文件：\n${result.conflicts.join('\n')}`}`,
          isError: true,
          error: { code: 'MERGE_CONFLICT', message: result.reason ?? '合并冲突' },
          output: result,
        }
      }
      return { output: result, content: `已合并到主工作区${result.commit === undefined ? '' : `（${result.commit.slice(0, 8)}）`}` }
    },
  })
  startupProfiler.mark('tools:three-quarter')

  // ---------------------------------------------------------- 交互式 PTY（P2-3）
  // `run_command` 是「发起 → 等结束」，处理不了登录提示 / 确认问答 / REPL。
  // 这里给 agent 一个持久 shell：start → send / read / expect → kill。
  registry.register({
    name: 'run_interactive',
    description:
      '在持久 PTY 里执行需要交互的命令（登录提示、确认问答、REPL、TUI）。' +
      'action=start 启动会话并返回 id；action=send 写入输入；action=read 读自上次读取以来的输出；' +
      'action=expect 等待输出里出现正则；action=kill 终止；action=list 列出会话。' +
      '与 run_command 的区别：run_command 适合一次性命令，这个适合需要来回交互的命令。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'send', 'read', 'expect', 'kill', 'list'] },
        id: { type: 'string', description: '会话 id（start 返回）' },
        command: { type: 'string', description: 'start：要执行的命令（留空则只开一个 shell）' },
        cwd: { type: 'string', description: 'start：工作目录，相对工作区根' },
        shell: { type: 'string', description: 'start：shell 路径（默认系统 shell）' },
        data: { type: 'string', description: 'send：要写入的输入（换行请显式加 \\n）' },
        pattern: { type: 'string', description: 'expect：正则' },
        timeout_ms: { type: 'number', description: 'expect：超时毫秒，默认 30000' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    run: async (args) => {
      const action = str(args.action)
      try {
        if (action === 'list') {
          return {
            output: { sessions: ptyService.listPty().map((item) => ({ id: item.id, shell: item.shell, cwd: item.cwd, exitCode: item.exitCode })) },
            content: ptyService.listPty().length === 0 ? '（没有交互式会话）' : ptyService.listPty().map((item) => `${item.id} ${item.shell} ${item.cwd}`).join('\n'),
          }
        }
        if (action === 'start') {
          const cwd = registry.resolvePath(str(args.cwd) || '.')
          const shell = str(args.shell) || ptyService.ptyDefaultShell()
          const command = str(args.command)
          // 有 command 时用 `shell -c command` 起一个一次性交互会话。
          const session = command.length === 0
            ? ptyService.startPty({ cwd, shell })
            : ptyService.startPty({ cwd, shell, env: { WEXORA_PTY_COMMAND: command } })
          if (command.length > 0) {
            // 让 shell 执行命令：`-c` 对 cmd / sh 都有效。
            ptyService.writePty(session.id, `${command}\n`)
          }
          return {
            output: { id: session.id, shell: session.shell, cwd: session.cwd },
            content: `已启动交互式会话 ${session.id}（${session.shell}）`,
          }
        }
        const id = str(args.id)
        if (id.length === 0) throw new Error('id 不能为空')
        if (action === 'send') {
          ptyService.writePty(id, str(args.data))
          return { output: { id, sent: str(args.data).length }, content: `已写入 ${str(args.data).length} 字符` }
        }
        if (action === 'read') {
          const result = ptyService.readPty(id)
          return {
            output: { id, text: result.text, eof: result.eof },
            content: result.text.length === 0 ? (result.eof ? '（会话已结束）' : '（暂无输出）') : result.text,
          }
        }
        if (action === 'expect') {
          const pattern = str(args.pattern)
          if (pattern.length === 0) throw new Error('expect 需要 pattern')
          const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 30_000
          const result = await ptyService.expectPty(id, new RegExp(pattern), timeoutMs)
          return {
            output: { id, matched: result.matched, text: result.text },
            content: result.matched ? `已匹配（${timeoutMs}ms 内）\n${result.text}` : `未匹配（${timeoutMs}ms）\n${result.text}`,
            ...(result.matched ? {} : { isError: true, error: { code: 'EXPECT_TIMEOUT', message: '等待匹配超时' } }),
          }
        }
        if (action === 'kill') {
          const killed = ptyService.killPty(id)
          return { output: { id, killed }, content: killed ? `已终止 ${id}` : `会话不存在：${id}` }
        }
        throw new Error(`未知 action：${action}`)
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          error: { code: 'PTY_FAILED', message: error instanceof Error ? error.message : String(error) },
        }
      }
    },
  })

  // ---------------------------------------------------------- Notebook 单元格（P2-7）
  // 之前的 notebook_exec 只能「跑一段代码」，没有单元格、没有状态延续。
  // 这里补上 Jupyter 式模型：单元格 CRUD + 拼接执行（变量能跨格延续）。
  const notebookSession = (): string => {
    const sessionId = currentToolSession()
    if (sessionId === undefined) throw new Error('notebook 需要所属会话')
    return sessionId
  }
  registry.register({
    name: 'notebook_open',
    description: '打开（或创建）当前会话的 notebook。language 可选 python / node，默认 python。已存在时直接返回现有单元格。',
    inputSchema: {
      type: 'object',
      properties: { language: { type: 'string', enum: ['python', 'node'] } },
      additionalProperties: false,
    },
    run: async (args) => {
      try {
        const language = args.language === 'node' ? 'node' : 'python'
        const notebook = notebooks.openNotebook(notebookSession(), language)
        return {
          output: { sessionId: notebook.sessionId, language: notebook.language, cells: notebook.cells },
          content: `notebook 已打开（${notebook.language}，${notebook.cells.length} 个单元格）`,
        }
      } catch (error) {
        return { content: String(error), isError: true, error: { code: 'NOTEBOOK_FAILED', message: String(error) } }
      }
    },
  })
  registry.register({
    name: 'notebook_edit',
    description:
      '新增或修改单元格。传 cell_id 则修改该格；不传则新增（after 指定插到哪一格之后，缺省追加到末尾）。' +
      'source 是代码文本。',
    inputSchema: {
      type: 'object',
      properties: {
        cell_id: { type: 'string' },
        source: { type: 'string' },
        after: { type: 'string', description: '新增时：插到哪个单元格之后' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    run: async (args) => {
      try {
        const sessionId = notebookSession()
        const source = str(args.source)
        const cellId = str(args.cell_id)
        const cell = cellId.length > 0
          ? notebooks.updateCell(sessionId, cellId, source)
          : notebooks.addCell(sessionId, source, str(args.after) || undefined)
        return { output: { cell }, content: `单元格 ${cell.id} 已更新` }
      } catch (error) {
        return { content: String(error), isError: true, error: { code: 'NOTEBOOK_FAILED', message: String(error) } }
      }
    },
  })
  registry.register({
    name: 'notebook_run',
    description:
      '执行一个单元格。会把它及之前所有格按顺序拼成一个脚本跑，所以前面格定义的变量在本格可用。' +
      '返回本格的 stdout / stderr / 退出码。',
    inputSchema: {
      type: 'object',
      properties: {
        cell_id: { type: 'string' },
        timeout_ms: { type: 'number' },
      },
      required: ['cell_id'],
      additionalProperties: false,
    },
    run: async (args) => {
      try {
        const sessionId = notebookSession()
        const cellId = str(args.cell_id)
        const cwd = sessions.cwdOf(sessionId)
        const { cell, result } = await notebooks.runCell(sessionId, cellId, {
          ...(cwd === undefined ? {} : { cwd }),
          workspaceRoot: registry.workspaceRoot(),
          ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
        })
        const output = [cell.stdout, cell.stderr].filter((part) => part.length > 0).join('\n')
        return {
          output: { cell, timedOut: result.timedOut },
          content: output.length === 0 ? `（单元格 ${cell.id} 执行完成，无输出）` : output,
          ...(cell.status === 'ok' ? {} : { isError: true, error: { code: 'CELL_FAILED', message: `退出码 ${cell.exitCode}` } }),
        }
      } catch (error) {
        return { content: String(error), isError: true, error: { code: 'NOTEBOOK_FAILED', message: String(error) } }
      }
    },
  })
  registry.register({
    name: 'notebook_list',
    description: '列出当前会话 notebook 的单元格（含每格的源码、状态、输出）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      try {
        const notebook = notebooks.getNotebook(notebookSession())
        if (notebook === undefined) return { output: { cells: [] }, content: '（还没有 notebook，先 notebook_open）' }
        const body = notebook.cells
          .map((cell, index) => `[${index}] ${cell.id} (${cell.status})\n${cell.source}`)
          .join('\n\n')
        return {
          output: { language: notebook.language, cells: notebook.cells },
          content: body.length === 0 ? '（空 notebook）' : body,
        }
      } catch (error) {
        return { content: String(error), isError: true, error: { code: 'NOTEBOOK_FAILED', message: String(error) } }
      }
    },
  })
  registry.register({
    name: 'notebook_reset',
    description: '清空 notebook 所有单元格的执行结果（保留源码），用于重跑。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      try {
        const notebook = notebooks.resetNotebook(notebookSession())
        return { output: { cells: notebook.cells }, content: `已重置 ${notebook.cells.length} 个单元格` }
      } catch (error) {
        return { content: String(error), isError: true, error: { code: 'NOTEBOOK_FAILED', message: String(error) } }
      }
    },
  })

  // ---------------------------------------------------------- 语义代码检索（P2-5）
  // `search_text` 是正则匹配，找「实现登录的函数」这类语义查询只能靠模型猜路径。
  // 这里补一个轻量索引：按块算特征哈希向量，检索时余弦排序。
  registry.register({
    name: 'index_workspace',
    description:
      '为当前工作区建立语义索引（按文件 mtime 增量更新）。之后可以用 semantic_search 做「找实现某功能的代码」这类查询。' +
      '索引存在 <dataDir>/index/ 下，不修改工作区。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      try {
        const root = registry.workspaceRoot()
        const result = await codeIndex.indexWorkspace(root)
        return {
          output: result,
          content: `已索引 ${result.files} 个文件 / ${result.chunks} 个代码块（${result.durationMs}ms）${result.truncated ? '（达到块数上限，已截断）' : ''}`,
        }
      } catch (error) {
        return { content: String(error), isError: true, error: { code: 'INDEX_FAILED', message: String(error) } }
      }
    },
  })
  registry.register({
    name: 'semantic_search',
    description:
      '按语义搜索工作区代码（需要先 index_workspace）。query 用自然语言描述你要找什么，' +
      '例如「处理用户登录鉴权的中间件」。返回最相关的代码块（文件 / 行号 / 片段 / 分数）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number', description: '返回条数，默认 10，上限 50' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: async (args) => {
      try {
        const query = str(args.query).trim()
        if (query.length === 0) throw new Error('query 不能为空')
        const limit = typeof args.limit === 'number' ? args.limit : 10
        const { hits, indexed } = codeIndex.searchWorkspace(registry.workspaceRoot(), query, limit)
        if (!indexed) {
          return {
            content: '还没有索引，先调用 index_workspace。',
            isError: true,
            error: { code: 'INDEX_MISSING', message: 'workspace not indexed' },
          }
        }
        const body = hits
          .map((hit) => `${hit.path}:${hit.startLine}-${hit.endLine} (score ${hit.score})\n${hit.text}`)
          .join('\n\n')
        return {
          output: { query, count: hits.length, hits },
          content: hits.length === 0 ? `（没有匹配「${query}」的代码块）` : body,
        }
      } catch (error) {
        return { content: String(error), isError: true, error: { code: 'SEARCH_FAILED', message: String(error) } }
      }
    },
  })

  /** 回退链：`agent-fallback-models` 的 `provider/model` 列表 + 默认模型。 */
  const fallbackModels = (): Array<{ provider: string; model: string }> => {
    const value = settings.value<{ models?: string }>('agent-fallback-models')
    const raw = typeof value?.models === 'string' ? value.models : ''
    const out: Array<{ provider: string; model: string }> = []
    for (const entry of raw.split(',')) {
      const item = entry.trim()
      if (item.length === 0) continue
      const slash = item.indexOf('/')
      if (slash <= 0 || slash >= item.length - 1) continue
      const provider = item.slice(0, slash)
      const model = item.slice(slash + 1)
      if (!llm.registered(provider)) continue
      out.push({ provider, model })
    }
    return out
  }

  const executor: LlmExecutor = {
    chatStream: async function* (request) {
      // E2E 专用：不连真实模型，第一步返回一个 read_file 工具调用，
      // 第二步看到 tool 结果后返回最终文本。让 E2E 能覆盖完整工具循环。
      if (process.env.WEXORA_E2E_MOCK === '1') {
        const hasToolResult = request.messages.some((message) => message.role === 'tool')
        if (!hasToolResult) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: '我先读一下文件。' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '我先读一下文件。' } }
          yield { type: 'tool-call-delta', index: 1, id: 'call-e2e', name: 'read_file', argumentsDelta: '{"path":"e2e.txt"}' }
          yield {
            type: 'block-end',
            index: 1,
            block: { type: 'tool-call', id: 'call-e2e', name: 'read_file', arguments: '{"path":"e2e.txt"}' },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '读到了。' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '读到了。' } }
        yield { type: 'usage', usage: { output_tokens: 5 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const run = (provider: string, model: string) => {
        const route = llm.resolveRoute(provider)
        return chatStream({
          provider,
          model,
          messages: request.messages,
          signal: request.signal,
          route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey },
          // G-3 / L-5：用户为该 provider 配的 `retryPolicy` 此前是死字段（全仓无
          // 消费者）。这里接上，让重试预算可以按 provider 调。
          ...(route.retryPolicy === undefined ? {} : { retryPolicy: route.retryPolicy }),
          ...(request.tools === undefined ? {} : { tools: request.tools }),
          ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
          ...(request.jsonMode === undefined ? {} : { jsonMode: request.jsonMode }),
          cacheControl: route.api === 'anthropic-messages',
        })
      }
      const chain: Array<{ provider: string; model: string }> = [
        { provider: request.provider, model: request.model },
        ...fallbackModels(),
      ]
      const fallback = llm.defaultSelection()
      if (fallback !== undefined) chain.push({ provider: fallback.provider, model: fallback.model })
      const seen = new Set<string>()
      const unique = chain.filter((item) => {
        const key = `${item.provider}/${item.model}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })

      let lastFinish: LlmChunk | undefined
      let lastError: unknown
      const primary = unique[0]
      for (const selection of unique) {
        let yielded = false
        let failed = false
        let announced = false
        try {
          for await (const chunk of run(selection.provider, selection.model)) {
            // 首包前失败才允许切备用模型；已经吐过正文就不再重试，避免重复副作用。
            if (chunk.type === 'finish' && chunk.reason.kind === 'error' && !yielded) {
              failed = true
              lastFinish = chunk
              break
            }
            if (chunk.type !== 'usage' && chunk.type !== 'finish') {
              if (!announced) {
                announced = true
                const isFallback =
                  primary !== undefined &&
                  (primary.provider !== selection.provider || primary.model !== selection.model)
                const reasonText =
                  lastError !== undefined
                    ? lastError instanceof Error
                      ? lastError.message
                      : String(lastError)
                    : lastFinish?.type === 'finish'
                      ? lastFinish.reason.message
                      : undefined
                yield {
                  type: 'model',
                  provider: selection.provider,
                  model: selection.model,
                  ...(isFallback && primary !== undefined
                    ? { fallbackFrom: `${primary.provider}/${primary.model}` }
                    : {}),
                  ...(isFallback && reasonText !== undefined && reasonText.length > 0
                    ? { reason: reasonText }
                    : {}),
                }
              }
              yielded = true
            }
            yield chunk
          }
        } catch (error) {
          if (yielded) throw error
          failed = true
          lastError = error
        }
        if (yielded) return
        if (!failed) return
      }
      if (lastFinish !== undefined) yield lastFinish
      else if (lastError !== undefined) throw lastError
    },
  }

  // 工具权限闸门（services/toolPermissions.ts）：白名单 / 拒绝 / 审批三级。
  // 拦下时抛错，SessionService 会把它落成 isError 的 tool/result 事件。
  // P1-8：预设的工具面 / MCP server 名单 / 技能选择
  const presetConfigOf = (sessionId?: string): AgentPresetConfig | undefined => {
    if (sessionId === undefined) return undefined
    try {
      const id = sessionsRef?.agentPresetOf(sessionId)
      const resolved = id ?? resolveDefaultAgentPreset(settings, agentPresets.list().presets)
      return agentPresets.configOf(resolved)
    } catch {
      return undefined
    }
  }

  const enhancements: SessionEnhancements = {
    skillsPrompt: (text, workspacePath, sessionId) =>
      skills.buildPrompt(text, workspacePath, presetConfigOf(sessionId)?.skills),
    agentPreset: (sessionId) => {
      const id = sessionsRef?.agentPresetOf(sessionId)
      // P1-11：新会话没有绑定预设时回落到默认预设。之前直接返回 undefined，
      // 新会话只有技能 / 记忆 / 环境，没有输出规则和工具使用规范。
      // 与 agentPreset.list / session.create 共用同一解析器：新键 → 旧键 → 静态 isDefault。
      const resolved = id ?? resolveDefaultAgentPreset(settings, agentPresets.list().presets)
      if (resolved === undefined) return undefined
      try {
        return agentPresets.promptOf(resolved)
      } catch {
        return undefined
      }
    },
    // P1-1：预设的工具面 / 预算 / 权限由会话每轮读取，作为硬边界执行。
    agentPresetConfig: (sessionId) => presetConfigOf(sessionId),
    // P2-36：回合开始前自动打 git 快照（每个会话一个固定 ref，update-ref 覆盖）。
    turnCheckpoint: async (sessionId, turn) => {
      try {
        const cwd = sessionsRef?.cwdOf(sessionId)
        if (cwd === undefined || cwd.length === 0) return
        if (!(await gitService.isGitRepo(cwd))) return
        // A1：按回合保留独立工作区快照 ref（含未提交/未跟踪改动，不动 HEAD 与真实 index）。
        if (typeof turn === 'number' && Number.isFinite(turn)) {
          const prefix = `s-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}`
          await gitService.snapshotWorktree(cwd, `${prefix}/t${turn}`)
        }
        // 兼容旧的单 ref 标签。
        if (await gitService.hasCommits(cwd)) await gitService.checkpoint(cwd, `turn-${sessionId}`)
      } catch {
        /* 非 git 仓库 / git 不可用 */
      }
    },
    tools: {
      // 需审批的工具不直接失败：发 `approval/requested` 帧、挂起本轮等人在
      // 卡片上点允许 / 拒绝，然后再决定放不放行（审批服务与框架同一套帧）。
      run: async (sessionId, name, args) => {
        // 逐步审阅执行硬门禁：本回合已完成 ≥1 步后，继续写/执行工具先拦下让模型汇报并结束本轮。
        const stepBlock = checkPlanStepwiseToolGate(sessionId, name)
        if (stepBlock !== undefined) {
          return {
            content: stepBlock.content,
            isError: true,
            error: { code: stepBlock.code, message: stepBlock.message },
          }
        }
        // B2：审批若带「修改参数后允许」，放行后把 toolArgs 换成用户确认后的版本。
        let toolArgs: Record<string, unknown> = args
        // 会话级工具（todo_write / ask_user_question）通过 AsyncLocalStorage
        // 拿到所属会话；问答还要一个可中止信号（点「停止」时让挂起的提问落地）。
        const gate = checkExecutionGate(name, sessionId, args, {
          requireApproval: presetConfigOf(sessionId)?.tools?.requireApproval,
        })
        if (!gate.ok) {
          if (gate.code === 'TOOL_APPROVAL_REQUIRED' && plans !== undefined) {
            const reason = typeof gate.details?.reason === 'string' ? gate.details.reason : undefined
            sessionsRef?.setState(sessionId, 'waiting-approval')
            // P0-2：把影响面带进审批。用户点「允许」时看到的应该是
            // 「哪一行变成了什么」，而不是只有工具名。dryRun 只做只读分析
            // （读目标文件、算 diff、判风险），不会执行工具。
            const preview = (() => {
              try {
                return registry.dryRun(name, args ?? {})
              } catch {
                return undefined
              }
            })()
            const approval = plans.requestApproval({
              sessionId,
              toolName: name,
              reason,
              arguments: args,
              ...(preview?.diff === undefined ? {} : { diff: preview.diff }),
              ...(preview === undefined ? {} : { effects: preview.effects }),
              ...(preview?.target === undefined ? {} : { target: preview.target }),
              ...(preview?.risk === undefined ? {} : { risk: preview.risk }),
            })
            const outcome = await plans.waitForApproval(approval.approvalId)
            sessionsRef?.setState(sessionId, 'running')
            if (outcome === 'timeout') {
              // 超时后审批帧还挂着：主动撤销，否则待办卡一直留到会话结束。
              plans.cancelApproval(sessionId, approval.approvalId)
              return {
                content: `工具「${name}」的审批超时：${reason ?? ''}`,
                isError: true,
                error: { code: 'TOOL_APPROVAL_TIMEOUT', message: reason ?? '审批超时' },
              }
            }
            if (outcome !== 'allowed-once') {
              return {
                content: `工具「${name}」的审批未通过（${outcome}）：${reason ?? ''}`,
                isError: true,
                error: { code: 'TOOL_APPROVAL_REQUIRED', message: reason },
              }
            }
            // B2：消费改参 / 总是允许决策详情。改参后重跑门禁做安全校验（普通审批要求视为已批准，
            // 硬性拒绝 / 只读 / 计划模式门禁仍拦截）。
            const decision = plans.consumeApprovalDecision(approval.approvalId)
            if (decision?.modifiedArgs !== undefined) {
              const recheck = checkExecutionGate(name, sessionId, decision.modifiedArgs, {
                requireApproval: presetConfigOf(sessionId)?.tools?.requireApproval,
              })
              if (!recheck.ok && recheck.code !== 'TOOL_APPROVAL_REQUIRED') {
                return {
                  content: `修改后的参数未通过权限校验：${recheck.message ?? recheck.code ?? '被拒绝'}`,
                  isError: true,
                  error: { code: recheck.code ?? 'TOOL_DENIED', message: recheck.message ?? '修改后的参数被权限策略拒绝' },
                }
              }
              toolArgs = decision.modifiedArgs
            }
            grantApproval(name, sessionId)
            auditLog.record({
              type: 'permission.granted',
              sessionId,
              actor: 'user',
              target: name,
              outcome: 'allowed-once',
            })
          } else {
            return {
              content: gate.message ?? `工具被拒绝：${name}`,
              isError: true,
              error: { code: gate.code ?? 'TOOL_DENIED', message: gate.message },
            }
          }
        }
        // ALS 上下文带上 sessionId：registry.run 内部还有一道无会话闸门，
        // 没有它「完全权限」会被重新拦成需要审批。
        // 同时把本会话的工作区根放进 ALS：文件类工具（read/write/edit/list/
        // glob/search/run_command）按会话工作区解析相对路径，而不是服务端 cwd。
        const toolRoot = sessionsRef?.cwdOf(sessionId)
        // P1-8：子智能体的写范围（非空时写类工具只能落在这些目录内）。
        const writeScope = sessionsRef?.writeScopeOf(sessionId)
        return runWithAccessModeSession(sessionId, () =>
          runWithQuestionSession(sessionId, () =>
            runWithTodoSession(sessionId, () =>
              // G-5：把 sessionId 放进观测表的 ALS（read-before-write 按会话隔离）。
              runWithObservationSession(sessionId, () =>
                runWithWriteScope(writeScope, () => runWithToolRoot(toolRoot, () => registry.run(name, toolArgs))),
              ),
            ),
          ),
        ).then((result) => {
          // X-7：文件工具成功执行后做嵌套 AGENTS.md 指令发现（只读探测，失败不影响工具结果）。
          if (
            result.isError !== true &&
            (name === 'read_file' || name === 'write_file' || name === 'edit_file') &&
            typeof toolArgs.path === 'string'
          ) {
            try {
              sessionsRef?.discoverInstructionsNear(sessionId, toolArgs.path as string)
            } catch {
              /* 指令发现失败不影响主链路 */
            }
          }
          return result
        })
      },
    },
    // 技能自带的 allowed-tools 收缩本轮工具面（全部命中技能都写了才约束）。
    // bot 专属工具（bot_memory / bot_soul）只在 bot 会话出现。
    toolList: (text: string, workspacePath?: string, sessionId?: string) => {
      const isBotSession = sessionId !== undefined && sessionsRef?.botIdOf(sessionId) !== undefined
      let tools = registry
        .list()
        .filter((tool) => (BOT_TOOL_NAMES.has(tool.name) ? isBotSession : true))
      const preset = presetConfigOf(sessionId)
      // P1-8：预设的 mcp.servers 覆盖会话级配置 / 空数组 = 不启用
      const servers = preset?.mcp?.servers
      if (servers !== undefined && servers.length > 0) {
        const wanted = new Set(servers.map((value) => value.trim().toLowerCase()))
        const prefixes = mcp
          .list()
          .filter(
            (record) =>
              wanted.has(record.id.toLowerCase()) || wanted.has(record.name.toLowerCase()),
          )
          .map((record) => mcpToolPrefix(record.name))
        tools = tools.filter(
          (tool) =>
            !tool.name.startsWith('mcp__') || prefixes.some((prefix) => tool.name.startsWith(prefix)),
        )
      }
      return filterTools(tools, skills.allowedToolsFor(text, workspacePath, preset?.skills))
    },
    // 新一轮开始：清掉上一轮的 todos 投影（框架的生命周期）。
    onTurnStart: (sessionId) => {
      todoService.clearOnTurnStart(sessionId)
      resetPlanStepTurn(sessionId)
    },
    // 取消回合：撤销挂起的问答 / 审批，避免工具循环等到超时。
    // 用 plansRef 而不是 plans：enhancements 构造时 plans 还没初始化。
    onCancel: (sessionId) => {
      questionService.cancel(sessionId)
      plansRef?.cancelAllForSession?.(sessionId)
      // 统一停止：父会话被停止时，其所有在跑后代子会话（含后台未等待项）一并取消。
      try {
        subagentsRef?.cancelDescendants(sessionId)
      } catch (error) {
        console.warn('[wexora-server] 取消后代子智能体失败：', error)
      }
    },
    // 目标循环：目标 active 且未到 maxGoalRounds 时，自动发起下一轮。
    goalLoop: (sessionId) => {
      // A-1：人工消息优先让位 / 队列暂停时不预留轮次（本轮回合内直接不续跑）。
      if (sessionsRef?.goalQueueYields(sessionId) === true) return undefined
      const projection = goals.projection(sessionId)
      if (projection === null) return undefined
      const { goal, roundsStarted } = projection
      if (goal.phase !== 'active') return undefined
      if (roundsStarted >= goal.maxGoalRounds) return undefined
      try {
        goals.markRoundStarted(sessionId, { id: goal.id, revision: goal.revision })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // A-1：markRoundStarted 失败不再静默停摆——转 blocked（round-reservation-failed）并写审计。
        try {
          const fresh = goals.projection(sessionId)
          if (fresh !== null) {
            goals.block(sessionId, { id: fresh.goal.id, revision: fresh.goal.revision }, { code: 'round-reservation-failed', message })
          }
        } catch (blockError) {
          console.warn('[wexora-server] goal 预留失败转 blocked 失败：', blockError)
        }
        auditLog.record({
          type: 'goal.round-reservation-failed',
          actor: 'system',
          target: goal.id,
          outcome: 'blocked',
          sessionId,
          data: { error: message },
        })
        return undefined
      }
      return `继续完成目标：${goal.objective}\n（第 ${roundsStarted + 1}/${goal.maxGoalRounds} 轮；完成后调用 goal 工具结束，或明确说明已完成。）`
    },
    goalTokens: (sessionId, tokens) => {
      const projection = goals.projection(sessionId)
      if (projection === null || tokens <= 0) return
      goals.addTokens(sessionId, { id: projection.goal.id, revision: projection.goal.revision }, tokens)
    },
    goalRoundRollback: (sessionId) => {
      const projection = goals.projection(sessionId)
      if (projection === null) return
      goals.releaseRound(sessionId, projection.goal.id)
    },
    // 上下文压缩：把被裁剪的旧消息交给 LLM 生成短摘要。
    summarize: async (sessionId, messages) => {
      const selection = sessionsRef?.currentSelection(sessionId) ?? llm.defaultSelection()
      if (selection === undefined) throw new Error('尚未选择模型：请先在设置里登记并选择一个供应商')
      // X-2：分段摘要（map-reduce）。
      //
      // 旧实现是 `.map(...).join('\n').slice(0, 12_000)` —— 把超长历史**静默**
      // 截断。被截掉的部分不仅不进摘要，连「存在过」这件事也一起丢了；而
      // 压缩恰恰在历史最长时触发，于是越需要摘要的时候丢得越多。
      // 现在按 6000 字符分段，每段各出一份摘要，再把分段摘要合成一份终稿。
      const CHUNK = 6_000
      const MAX_CHUNKS = 8 // 段数上限：再多说明压缩触发点该前移，而不是继续堆调用
      const chunks: string[] = []
      let current = ''
      for (const line of messages.map((message) => `${message.role}: ${message.content}`)) {
        if (line.length > CHUNK) {
          if (current.length > 0) {
            chunks.push(current)
            current = ''
          }
          for (let offset = 0; offset < line.length; offset += CHUNK) chunks.push(line.slice(offset, offset + CHUNK))
          continue
        }
        if (current.length > 0 && current.length + line.length > CHUNK) {
          chunks.push(current)
          current = ''
        }
        current += (current.length === 0 ? '' : '\n') + line
      }
      if (current.length > 0) chunks.push(current)
      if (chunks.length === 0) chunks.push('（无可压缩内容）')
      // 超上限时把溢出部分并回最后一段（而不是丢弃）。
      const segments = chunks.length > MAX_CHUNKS ? [...chunks.slice(0, MAX_CHUNKS - 1), chunks.slice(MAX_CHUNKS - 1).join('\n')] : chunks

      const instruction = (task: string, length: number) =>
        [
          task,
          `请把内容压缩成不超过 ${length} 字的中文摘要。`,
          '保留：关键事实、用户决定、文件路径、已完成 / 未完成事项、失败原因。',
          '不要解释你在做什么，只输出摘要本身。',
        ].join('\n')

      const partials: string[] = []
      for (const segment of segments) {
        const reply = await runLlm(
          selection.provider,
          selection.model,
          [{ role: 'user', content: `${instruction('请把下面的对话历史片段压缩成摘要。', 300)}\n\n${segment}` }],
          undefined,
          // L-9：压缩也是独立计费调用（且每回合可能触发多次）。
          { purpose: 'workflow', sessionId },
        )
        const text = reply.text.trim()
        if (text.length > 0) partials.push(text)
      }
      if (partials.length === 0) return ''
      if (partials.length === 1) return partials[0]
      const merged = await runLlm(
        selection.provider,
        selection.model,
        [
          {
            role: 'user',
            content: [
              '下面是同一批对话历史的分段摘要。请把它们合并成一份连贯的中文摘要。',
              '请把内容压缩成不超过 400 字的中文摘要。',
              '保留：关键事实、用户决定、文件路径、已完成 / 未完成事项、失败原因。',
              '不要解释你在做什么，只输出摘要本身。',
              '',
              partials.join('\n\n'),
            ].join('\n'),
          },
        ],
        undefined,
        { purpose: 'workflow', sessionId },
      )
      return merged.text
    },
    // L-3：上下文窗口按「用户登记的 (provider, model)」解析，内置目录只作兜底。
    modelWindow: (provider, model) => llm.limits(provider, model).contextWindow,
    // L-2：单次输出上限同理（此前只有 Anthropic 传 max_tokens）。
    maxOutputTokens: (provider, model) => llm.limits(provider, model).maxTokens,
    // 模型路由：短任务走快模型，长/复杂任务走强模型。
    routeSelection: ({ content, tools, primary }) => {
      const pick = (ns: string): { provider: string; model: string } | undefined => {
        const value = settings.value<{ provider?: string; model?: string }>(ns)
        if (
          value !== undefined &&
          typeof value.provider === 'string' &&
          typeof value.model === 'string' &&
          value.model.length > 0 &&
          llm.registered(value.provider)
        ) {
          return { provider: value.provider, model: value.model }
        }
        return undefined
      }
      const complex = content.length > 8_000 || /代码|重构|架构|设计|review|调试/i.test(content)
      if (complex) return pick('agent-strong-model') ?? primary
      if (content.length < 80 && tools.length === 0) return pick('agent-fast-model') ?? primary
      return primary
    },
    // 完成后自评：检查任务是否真正完成，结果落 session/reflection。
    reflect: async (sessionId, transcript) => {
      const selection = sessionsRef?.currentSelection(sessionId) ?? llm.defaultSelection()
      if (selection === undefined) throw new Error('尚未选择模型：请先在设置里登记并选择一个供应商')
      const reply = await runLlm(selection.provider, selection.model, [
        {
          role: 'user',
          content: [
            '你是任务审查员。请检查下面的执行记录，判断任务是否真正完成。',
            '只输出不超过 200 字的中文结论：已完成什么、还缺什么、下一步建议。',
            '不要复述过程，不要输出 Markdown 标题。',
            '以工具返回为准：如果工具结果显示文件已生成（例如 saved: xxx.pptx、已写入 …、退出码 0），就算完成，不要因为正文没提到就判为未完成。',
            '',
            transcript,
          ].join('\n'),
        },
      ], undefined, { purpose: 'eval', sessionId })
      return reply.text
    },
    // P1-6：回合结束但计划未完成 → stopped 终态；继续执行只跑未完成步骤。
    planStopped: (sessionId) => plans?.markStopped(sessionId),
    // 逐步审阅执行：模型汇报完本步后允许结束本轮，由用户确认开启下一回合。
    planYieldTurn: (sessionId) => shouldYieldPlanTurn(sessionId),
    // 回合正常结束（模型给出最终答复）时把计划剩余条目补完，避免残留 pending
    // 条目让会话反复进入 stopped 终态。
    completePlan: (sessionId) => {
      plans?.completeRemaining(sessionId)
    },
    // 任务清单（todo_write）还有未完成项 → 回合结束前自动续跑，不等用户手动「继续」。
    todoOpen: (sessionId) => {
      const list = todoService.projection(sessionId)
      if (list === null || list.length === 0) return undefined
      const pending = list.filter((item) => item.status === 'pending')
      const inProgress = list.filter((item) => item.status === 'in_progress')
      if (pending.length + inProgress.length === 0) return undefined
      const focus = inProgress[0] ?? pending[0]
      return {
        pending: pending.length,
        inProgress: inProgress.length,
        ...(focus === undefined ? {} : { focus: focus.content }),
        items: [...pending, ...inProgress].map((item) => item.content),
      }
    },
    planNextStep: (sessionId) => {
      const stopped = plans?.markStopped(sessionId)
      if (stopped === undefined || stopped.openSteps === 0) return undefined
      const focus = stopped.items.find((item: { status: string; content: string }) => item.status !== 'completed')
      return focus === undefined ? undefined : `继续执行计划中的下一步：${focus.content}`
    },
    // 自动记忆抽取：启发式，不调用 LLM；只挑带信号的短句。
    memoryExtract: (sessionId, messages) => {
      const cfg = settings.value<{ autoExtractEnabled?: boolean; autoExtractMode?: string }>('wexora-memory')
      if (cfg.autoExtractEnabled === false || memory === undefined) return
      const workspaceId = sessionsRef?.workspaceOf(sessionId)
      if (cfg.autoExtractMode !== 'llm') {
        memory.extractFromTranscript(messages, workspaceId !== undefined ? { workspaceId } : {})
        return
      }
      // LLM 语义提炼：后台异步执行，单会话防重入，失败只记日志不影响回合收尾。
      if (llmMemoryInflight.has(sessionId)) return
      const selection = sessionsRef?.currentSelection(sessionId) ?? llm.defaultSelection()
      if (selection === undefined) return
      llmMemoryInflight.add(sessionId)
      void runLlmMemoryExtraction(
        {
          complete: async (msgs, system, meta) => {
            const reply = await runLlm(selection.provider, selection.model, msgs, system, {
              purpose: 'eval',
              sessionId,
              maxOutputTokens: meta.maxOutputTokens,
              timeoutMs: meta.timeoutMs,
            })
            return reply.text
          },
          listExisting: () => {
            const globals = memory.list('global', undefined, 100).facts.map((f: { text: string }) => ({ text: f.text, scope: 'global' }))
            const locals = workspaceId !== undefined ? memory.list('workspace', workspaceId, 100).facts.map((f: { text: string }) => ({ text: f.text, scope: 'workspace' })) : []
            return [...locals, ...globals]
          },
          remember: (rec) => memory.remember(rec),
        },
        { ...(workspaceId !== undefined ? { workspaceId } : {}), messages },
      )
        .catch((error: unknown) => {
          console.warn('[wexora-server] LLM 记忆提炼失败（不影响会话回合）：', error instanceof Error ? error.message : String(error))
        })
        .finally(() => {
          llmMemoryInflight.delete(sessionId)
        })
    },
  }
  if (memory !== undefined) {
    // 记忆提示注入：sessions.ts 需要 `memoryPrompt(sessionId, text, workspaceId)`
    // 钩子才会真正调用（与 `skillsPrompt` 并列）；未支持时该键被忽略，
    // 不影响现有行为。见交付说明里的待办。
    ;(enhancements as SessionEnhancements & {
      memoryPrompt?: SessionEnhancements['memoryPrompt']
    }).memoryPrompt = (sessionId, text, workspaceId, opts) => {
      // 首次引导设置的默认称呼：每轮都注入，保证「用你喜欢的称呼」稳定生效（子智能体精简注入时省略）。
      const address = settings.value<{ address?: string }>('wexora-onboarding').address
      const addressPrompt =
        opts?.globalOnly !== true && typeof address === 'string' && address.trim().length > 0
          ? `# 用户称呼\n在回复中用「${address.trim()}」称呼用户。`
          : ''
      const memoryCfg = settings.value<{ injectEnabled?: boolean }>('wexora-memory')
      const memoryPrompt = memoryCfg.injectEnabled === false
        ? ''
        : memory.buildPrompt({
            sessionId,
            text,
            ...(workspaceId === undefined || opts?.globalOnly === true ? {} : { workspaceId }),
            ...(opts?.budgetTokens === undefined ? {} : { budgetTokens: opts.budgetTokens }),
            ...(opts?.globalOnly === true ? { globalOnly: true } : {}),
          })
      return [addressPrompt, memoryPrompt].filter((part) => part.length > 0).join('\n\n')
    }
  }

  // bot 身份 / 记忆 / 规则注入（P0）：sessions.ts 在 memoryPrompt 之后调用；
  // 不是 bot 会话时 BotService 返回空串。回合收尾负责 first-run 与记忆写保护。
  enhancements.botPrompt = (sessionId) => botsRef?.promptForSession(sessionId) ?? ''
  // P2-1：回合结束时同时做 bot 收尾与预设遥测采样；任一失败不影响另一条。
  enhancements.onTurnEnd = (sessionId) => {
    try {
      botsRef?.onTurnEnd(sessionId)
    } finally {
      try {
        presetGovernanceRef?.observeSession(sessionId)
      } catch {
        /* 遥测失败不能影响正常回合 */
      }
    }
  }

  // 计划 / 审批事件同步落进会话事件流（session.history 才看得到审计对）。
  setPlanSessionEventSink((sessionId, type, data) => sessionsRef?.appendExternal(sessionId, type, data))
  // 任务板：todo/write 同样要进会话事件流。
  setTodoSessionEventSink((sessionId, type, data) => sessionsRef?.appendExternal(sessionId, type, data))
  startupProfiler.mark('tools:registered')

  const sessions = new SessionService(
    executor,
    enhancements,
    // 默认模型：优先设置里选的（前提是它已登记），否则取第一个已登记可用的
    // route；都没有时返回 undefined —— 那种情况下对话页会提示「请先选择模型」。
    () => {
      const value = settings.value<{ provider?: string; model?: string; reasoningEffort?: string }>('agent-default-model')
      if (typeof value.provider === 'string' && typeof value.model === 'string' && llm.registered(value.provider)) {
        return {
          provider: value.provider,
          model: value.model,
          ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}),
        }
      }
      return llm.defaultSelection()
    },
    // 新会话挂到工作区，侧栏的工作区分组才有内容。
    (workspaceId, sessionId) => workspace.attachSession(workspaceId, sessionId),
    // 会话带工作区目录：框架的 composer 靠 cwd 判断「已绑定」。
    (workspaceId) => workspace.get(workspaceId ?? 'default')?.path,
    // 首轮回复后异步生成中文标题（失败回退首句）。
    generateSessionTitle,
  )
  sessionsRef = sessions
  // L-8：标题模型走 `agent-model-routing.title`（空则回落主模型）；思考预算按任务档位走 `agent-model-routing.thinkingBudget`。
  sessions.setTitleRouteProvider(() => parseModelRoute(settings.value<ModelRoutingConfig>('agent-model-routing').title))
  sessions.setThinkingBudgetRouteProvider((kind) =>
    resolveThinkingBudgetFromRouting(
      settings.value<ModelRoutingConfig>('agent-model-routing'),
      kind,
      settings.value<{ thinkingBudget?: number }>('agent-context').thinkingBudget,
    ),
  )
  // B3：后台提问稍后作答时，把答案作为后续用户输入投递回会话（运行中走工具边界插话）。
  questionService.setAnswerSink((sessionId, text) => sessions.deliverExternalAnswer(sessionId, text))
  // P2-1：预设治理。runner 用真实 LLM 执行器跑 eval；没有模型时
  // runEval 会明确返回 offline，不会把「没跑」当成「通过」。
  presetGovernanceRef = new PresetGovernanceService({
    presets: agentPresets,
    sessions,
    runner: createPresetEvalRunner({
      configOf: (id) => agentPresets.configOf(id),
      promptOf: (id) => agentPresets.promptOf(id),
      executor,
      tools: registry,
      selectModel: (suiteModel?: string) => {
        // L-8：suite 指定模型 → agent-model-routing.eval → 全局默认模型。
        const explicit = parseModelRoute(suiteModel) ?? parseModelRoute(settings.value<ModelRoutingConfig>('agent-model-routing').eval)
        if (explicit !== undefined && llm.registered(explicit.provider)) {
          return {
            provider: explicit.provider,
            model: explicit.model,
            ...(explicit.reasoningEffort !== undefined ? { reasoningEffort: explicit.reasoningEffort } : {}),
          }
        }
        const value = settings.value<{ provider?: string; model?: string; reasoningEffort?: string }>('agent-default-model')
        if (typeof value.provider === 'string' && typeof value.model === 'string' && llm.registered(value.provider)) {
          return {
            provider: value.provider,
            model: value.model,
            ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}),
          }
        }
        return llm.defaultSelection()
      },
    }),
  })
  startupProfiler.mark('sessions:loaded')
  // P2-7：任务中心（跨类型统一视图）。会话回合在 prompt 里登记。
  const taskCenter = new TaskCenter()
  sessions.setTaskCenter(taskCenter)
  // P2-7：工作流 / 作业 / 定时任务 / 子智能体都登记到任务中心。
  workflows.setTaskCenter(taskCenter)
  jobs.setTaskCenter(taskCenter)
  scheduler.setTaskCenter(taskCenter)
  // P2-2：提示词库（版本 / 发布 / 回滚 / diff）。
  const promptLibrary = new PromptLibrary()
  // P2-2：会话绑定提示词包。只有 published 包的 currentVersion 生效。
  sessions.setPromptPackProvider((id) => {
    try {
      const pack = promptLibrary.get(id)
      if (pack.status !== 'published') return undefined
      const version = pack.versions.find((item) => item.version === pack.currentVersion)
      return version?.layers
    } catch {
      return undefined
    }
  })
  // P3-1：自动更新（检查 / 下载 / 校验 / 暂存 / 回滚）。
  const updater = new Updater({
    version: HOST_VERSION,
    ...(process.env.WEXORA_UPDATE_URL === undefined ? {} : { manifestUrl: process.env.WEXORA_UPDATE_URL }),
    ...(process.env.WEXORA_UPDATE_CHANNEL === undefined ? {} : { channel: process.env.WEXORA_UPDATE_CHANNEL }),
  })
  // P3-2：资源回执台账（技能 / MCP / 模板 / 工具）。
  const resources = new ResourceRegistry()
  skills.setResourceRegistry(resources)
  // P1-7：项目提示词通道。默认 user（项目文件是输入，不是授权）；只有
  // 管理员在设置里显式信任（developer）才进 system。
  sessions.setProjectChannelProvider(() => {
    const value = settings.value<{ projectChannel?: string }>('prompt-trust')
    return value.projectChannel === 'developer' ? 'developer' : undefined
  })
  // P1-3：推理链回灌开关。默认关闭（省 token）；开启后 Anthropic 会带签名
  // 回传 thinking 块，OpenAI 兼容协议回传 `reasoning_content`。
  settings.register({
    ns: 'agent-context',
    schema: compileSchema(
      objectNode({
        keepReasoning: { type: 'boolean', meta: {} },
        thinkingBudget: { type: 'number', meta: {} },
      }),
    ),
    base: { keepReasoning: false, thinkingBudget: 0 },
    applies: 'live',
  })
  sessions.setReasoningContextProvider(() => {
    const value = settings.value<{ keepReasoning?: boolean }>('agent-context')
    return value.keepReasoning === true
  })
  sessions.setThinkingBudgetProvider(() => {
    const value = settings.value<{ thinkingBudget?: number }>('agent-context')
    return typeof value.thinkingBudget === 'number' ? value.thinkingBudget : undefined
  })
  // B-3：bot 的模型 / 预设 / 权限档位此前只是死配置（存在 bot 记录里但会话从不使用）。
  // 服务层只在 bot 真配了对应字段时才带键（不是 undefined），所以这里「有键才覆盖」，
  // 未配置的 bot 继续跟随全局默认模型与全局默认权限档位。
  // 失败只 warn 不抛：bot 拉起一个会话不该因为配置写错而整个挂掉。
  const asSessionAccessMode = (mode: string): typeof DEFAULT_SESSION_ACCESS_MODE =>
    mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access'
      ? mode
      : DEFAULT_SESSION_ACCESS_MODE
  const applyBotIdentity = (
    sessionId: string,
    input: {
      agentPreset?: string
      model?: { provider: string; model: string; reasoningEffort?: string }
      permissionMode?: string
    },
  ): void => {
    if (input.agentPreset !== undefined) {
      try {
        sessions.setAgentPreset(sessionId, input.agentPreset)
      } catch (error) {
        console.warn(`[wexora-server] 应用 bot 预设失败（${input.agentPreset}）：`, error)
      }
    }
    if (input.model !== undefined) {
      try {
        sessions.selectModel(
          sessionId,
          input.model.provider,
          input.model.model,
          input.model.reasoningEffort,
        )
      } catch (error) {
        console.warn(
          `[wexora-server] 应用 bot 模型失败（${input.model.provider}/${input.model.model}）：`,
          error,
        )
      }
    }
    if (input.permissionMode !== undefined) {
      try {
        setSessionAccessMode(
          sessionId,
          asSessionAccessMode(input.permissionMode === 'default' ? DEFAULT_SESSION_ACCESS_MODE : input.permissionMode),
        )
      } catch (error) {
        console.warn(`[wexora-server] 应用 bot 权限档位失败（${input.permissionMode}）：`, error)
      }
    }
  }
  // bot 域（P0）：身份 / home 文件夹 / SOUL / MEMORY / Home Chat。
  // 会话能力通过 hooks 注入，避免 BotService 反向依赖 SessionService。
  const bots = new BotService({
    createSession: (input) => {
      const created = sessions.create({
        cwd: input.cwd,
        ...(input.title === undefined ? {} : { title: input.title }),
        botId: input.botId,
        botChatKind: input.botChatKind,
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      })
      applyBotIdentity(created.sessionId, input)
      return created
    },
    listSessions: () =>
      sessions.list().items.map((item) => ({
        sessionId: item.sessionId,
        title: typeof item.projections?.values?.title === 'string' ? item.projections.values.title : '',
        updatedAt: item.updatedAt,
        ...(item.botId === undefined ? {} : { botId: item.botId }),
        ...(item.botChatKind === undefined ? {} : { botChatKind: item.botChatKind }),
      })),
    hasSession: (sessionId) => sessions.hasSession(sessionId),
    botIdOf: (sessionId) => sessions.botIdOf(sessionId),
    setBotKind: (sessionId, kind) => sessions.setBotKind(sessionId, kind),
    workspacePath: (workspaceId) => workspace.get(workspaceId ?? 'default')?.path,
    // bot 权限档位 → 会话访问模式（default 跟随全局默认）。
    setAccessMode: (sessionId, mode) =>
      setSessionAccessMode(sessionId, asSessionAccessMode(mode)),
    // bot.duplicate：复制身份 / 记忆 / 自动化（复制后默认暂停）。
    duplicateAutomations: (sourceBotId, targetBotId) => {
      for (const automation of automations.list(sourceBotId).automations) {
        try {
          automations.create({
            botId: targetBotId,
            name: automation.name,
            kind: automation.kind,
            ...(automation.schedule === undefined ? {} : { schedule: automation.schedule }),
            ...(automation.event === undefined ? {} : { event: automation.event }),
            ...(automation.webhook === undefined
              ? {}
              : { webhook: { signingSecretRef: automation.webhook.signingSecretRef } }),
            prompt: automation.prompt,
            ...(automation.reportTo === undefined ? {} : { reportTo: automation.reportTo }),
            ...(automation.lookAround === undefined ? {} : { lookAround: automation.lookAround }),
            ...(automation.memoryUpkeep === undefined ? {} : { memoryUpkeep: automation.memoryUpkeep }),
            enabled: false,
          })
        } catch (error) {
          console.warn(`[wexora-server] 复制自动化失败（${automation.id}）：`, error)
        }
      }
    },
  })
  botsRef = bots
  // bot 工作项（P1）：跨会话、事件溯源；回答 / handoff 通过 wake 回到会话。
  const botItems = new BotItemService({
    wake: (sessionId, text) => {
      void sessions
        .prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text }] })
        .catch((error: unknown) => {
          console.warn(`[wexora-server] bot item 唤醒会话失败（${sessionId}）：`, error)
        })
    },
    homeChat: (botId) => {
      try {
        return bots.homeChat(botId).sessionId
      } catch {
        return undefined
      }
    },
    onAnswer: (item, answer) => {
      if (!/允许|approve|yes|可以/i.test(answer)) return
      try {
        const meta = JSON.parse(item.description ?? '{}') as {
          kind?: string
          senderId?: string
          senderName?: string
          source?: string
          workspaceId?: string
        }
        if (meta.kind !== 'connector-access' || meta.senderId === undefined || meta.source === undefined) return
        bots.addMember(item.ownerBotId, {
          id: meta.senderId,
          name: meta.senderName ?? meta.senderId,
          source: meta.source as never,
          ...(meta.workspaceId === undefined ? {} : { workspaceId: meta.workspaceId }),
        })
      } catch (error) {
        console.warn('[wexora-server] connector 授权自动加成员失败：', error)
      }
    },
  })
  // bot 专属工具在 automations / connectors 构造后注册（见下方）。
  // P4-10：bot 的 MEMORY.md 同步进全局记忆索引，普通会话也能召回。
  // 按行写入（MEMORY.md 是「一行一条事实」的形态），带 bot 作用域与标签。
  if (memory !== undefined) {
    bots.setMemoryHook((botId, text) => {
      const lines = text
        .split('\n')
        .map((line) => line.replace(/^[-*]\s+/, '').trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'))
      for (const line of lines.slice(0, 200)) {
        try {
          memory.remember({
            text: line,
            scope: 'workspace',
            scopeId: `bot:${botId}`,
            tags: ['bot', `bot:${botId}`],
            source: `bot:${botId}`,
          })
        } catch {
          /* 单条失败不影响其余 */
        }
      }
    })
  }
  // C-9：预设 permissions.sandbox / writeScope / network 真正落到会话上。
  const applyPresetPermissions = (sessionId: string, presetId: string | undefined): void => {
    try {
      const permissions = agentPresets.rawPermissionsOf(presetId)
      if (permissions?.sandbox !== undefined) setSessionSandbox(sessionId, permissions.sandbox)
      if (permissions?.writeScope !== undefined && permissions.writeScope.length > 0) {
        const cwd = sessions.cwdOf(sessionId) || process.cwd()
        sessions.setSubagentCaps(sessionId, {
          writeScope: permissions.writeScope.map((dir) => (path.isAbsolute(dir) ? dir : path.resolve(cwd, dir))),
        })
      }
      if (permissions?.network !== undefined) setSessionNetworkPolicy(sessionId, permissions.network)
      else clearSessionNetworkPolicy(sessionId)
    } catch (error) {
      console.warn('[wexora-server] 应用预设权限失败：', error)
    }
  }
  sessions.onAgentPresetApplied = applyPresetPermissions
  for (const item of sessions.list().items) {
    if (item.agentPreset !== undefined) applyPresetPermissions(item.sessionId, item.agentPreset)
  }

  // bot 自动化（P2）：定时 / 事件 / webhook 的 prompt run。
  const automations = new BotAutomationService({
    // B-3：把 bot 的模型 / 预设 / 权限档位交给自动化服务（服务层自己 decide 用不用）。
    botOf: (botId) => bots.get(botId),
    setAccessMode: (sessionId, mode) =>
      setSessionAccessMode(sessionId, asSessionAccessMode(mode)),
    pruneAutomationSessions: (botId, keep) => sessions.pruneAutomationSessions(botId, keep),
    createSession: (input) => {
      const created = sessions.create({
        botId: input.botId,
        botChatKind: 'automation',
        title: input.title,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.botItemId === undefined ? {} : { botItemId: input.botItemId }),
        ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      })
      applyBotIdentity(created.sessionId, input)
      return created
    },
    prompt: async (sessionId, text) => {
      await sessions.prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text }] })
    },
    isRunning: (sessionId) => sessions.isRunning(sessionId),
    finalText: (sessionId) => sessions.finalText(sessionId),
    homeChat: (botId) => {
      try {
        return bots.homeChat(botId).sessionId
      } catch {
        return undefined
      }
    },
    // `automation.chatId` 指定会话时复用，而不是每次新建 automation 会话。
    hasSession: (sessionId) => sessions.hasSession(sessionId),
    workspacePath: (botId) => {
      try {
        const bot = bots.get(botId)
        return workspace.get(bot.workspaceId ?? 'default')?.path ?? bots.homeDir(bot.folder)
      } catch {
        return undefined
      }
    },
    secret: (ref) => credentials.resolve(ref),
    setSecret: (ref, value) => credentials.set(ref, value),
    isBotPaused: (botId) => {
      try {
        return bots.get(botId).paused
      } catch {
        return false
      }
    },
    setToolAllowlist: (sessionId, tools) => sessions.setToolAllowlist(sessionId, tools),
    memoryUpkeep: (botId, text) => {
      bots.memoryUpkeep(botId, text)
    },
    report: (target, text, chatId) => {
      if (target.kind === 'connector' && target.id !== undefined) {
        void connectorsRef
          ?.sendToConnector(target.id, chatId ?? 'automation', text)
          .catch((error: unknown) => {
            console.warn(`[wexora-server] automation 连接器回报失败（${target.id}）：`, error)
          })
      }
    },
  })
  automations.start()
  // bot 连接器（P2）：入站消息 → bot 会话 → 回复；未授权 sender 建审批 item。
  const connectors = new BotConnectorService({
    getBot: (botId) => bots.get(botId),
    // B-3：connector thread 会话也要按 bot 的权限档位走。
    setAccessMode: (sessionId, mode) =>
      setSessionAccessMode(sessionId, asSessionAccessMode(mode)),
    createSession: (input) => {
      const created = sessions.create({
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        botId: input.botId,
        botChatKind: 'thread',
        title: input.title,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      })
      applyBotIdentity(created.sessionId, input)
      return created
    },
    hasSession: (sessionId) => sessions.hasSession(sessionId),
    prompt: async (sessionId, text) => {
      await sessions.prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text }] })
    },
    isRunning: (sessionId) => sessions.isRunning(sessionId),
    finalText: (sessionId) => sessions.finalText(sessionId),
    homeChat: (botId) => {
      try {
        return bots.homeChat(botId).sessionId
      } catch {
        return undefined
      }
    },
    workspacePath: (botId) => {
      try {
        const bot = bots.get(botId)
        return workspace.get(bot.workspaceId ?? 'default')?.path ?? bots.homeDir(bot.folder)
      } catch {
        return undefined
      }
    },
    canAsk: (bot, sender) => botCanAsk(bot, sender),
    requestAccess: ({ botId, chatId, sender, connector }) => {
      try {
        const { item } = botItems.create({
          botId,
          chatId,
          title: `授权 ${sender.name} via ${connector.service}`,
          description: JSON.stringify({
            kind: 'connector-access',
            connectorId: connector.id,
            senderId: sender.id,
            senderName: sender.name,
            source: sender.source,
            ...(sender.workspaceId === undefined ? {} : { workspaceId: sender.workspaceId }),
          }),
          source: { kind: 'thread', title: connector.name },
          madeBy: null,
          actor: { kind: 'system', why: 'connector access request' },
        })
        botItems.status(item.uid, 'working', { actor: { kind: 'system', why: 'access request' } })
        botItems.ask(
          item.uid,
          `是否允许 ${sender.name} 通过 ${connector.service} 向 ${bots.get(botId).name} 提问？`,
          { options: ['允许', '拒绝'], actor: { kind: 'system', why: 'access request' } },
        )
      } catch (error) {
        console.warn('[wexora-server] 创建 connector 授权 item 失败：', error)
      }
    },
    triggerEvent: (source, payload) => {
      void automations.triggerEvent(source, payload)
    },
    setCredential: (ref, value) => credentials.set(ref, value),
    resolveCredential: (ref) => credentials.resolve(ref),
    unsetCredential: (ref) => credentials.unset(ref),
    isBotPaused: (botId) => {
      try {
        return bots.get(botId).paused
      } catch {
        return false
      }
    },
  })
  connectorsRef = connectors
  void connectors.start()
  // bot worker（P3）：独立 worktree / 分支 / 会话；报告回 bot Home Chat。
  const workers = new BotWorkerService({
    // B-3：worker 会话同样继承 bot 的模型 / 预设 / 权限档位。
    botOf: (botId) => bots.get(botId),
    setAccessMode: (sessionId, mode) =>
      setSessionAccessMode(sessionId, asSessionAccessMode(mode)),
    workspacePath: (botId) => {
      try {
        const bot = bots.get(botId)
        return workspace.get(bot.workspaceId ?? 'default')?.path
      } catch {
        return undefined
      }
    },
    homeDir: (botId) => {
      try {
        return bots.homeDir(bots.get(botId).folder)
      } catch {
        return undefined
      }
    },
    createWorktree: (cwd, botId, ref) => {
      try {
        return createBotWorktree(cwd, bots.get(botId).folder, ref)
      } catch {
        return undefined
      }
    },
    // `bot.worker.cleanup`：删 worktree 目录（git worktree remove，失败回退 rm）。
    removeWorktree: (cwd, dir) => {
      try {
        removeWorktree(cwd, dir)
      } catch (error) {
        console.warn(`[wexora-server] 清理 worker worktree 失败（${dir}）：`, error)
      }
    },
    createSession: (input) => {
      const created = sessions.create({
        botId: input.botId,
        botChatKind: 'worker',
        ...(input.botItemId === undefined ? {} : { botItemId: input.botItemId }),
        cwd: input.cwd,
        title: input.title,
        ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      })
      applyBotIdentity(created.sessionId, input)
      return created
    },
    prompt: async (sessionId, text) => {
      await sessions.prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text }] })
    },
    isRunning: (sessionId) => sessions.isRunning(sessionId),
    finalText: (sessionId) => sessions.finalText(sessionId),
    cancel: (sessionId) => sessions.cancel(sessionId),
    homeChat: (botId) => {
      try {
        return bots.homeChat(botId).sessionId
      } catch {
        return undefined
      }
    },
    wake: (sessionId, text) => {
      void sessions
        .prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text }] })
        .catch((error: unknown) => {
          console.warn(`[wexora-server] worker 报告失败（${sessionId}）：`, error)
        })
    },
    linkItem: (itemUid, kind, ref) => {
      botItems.link(itemUid, kind, ref, { actor: { kind: 'system', why: 'worker' } })
    },
  })
  // bot 专属工具：只在 bot 会话的工具面里出现（见上面的 toolList 过滤）。
  // A-9：把 bot 工作项与待批准计划接入统一任务中心视图（执行态之外的待办 / 提案态镜像）。
  taskCenter.registerSource('botItem', () => {
    const rows: TaskEntry[] = []
    for (const { botId, item } of botItems.allItems(500)) {
      const mapped =
        item.status === 'working'
          ? 'running'
          : item.status === 'done'
            ? 'completed'
            : item.status === 'canceled'
              ? 'cancelled'
              : 'pending'
      rows.push({
        id: 'botItem:' + item.uid,
        kind: 'botItem',
        refId: item.uid,
        sessionId: item.chatId,
        title: '[' + botId + '] ' + item.title,
        status: mapped,
        revision: item.version,
        createdAt: item.createdAt,
        updatedAt: item.lastActivityAt,
      })
    }
    return rows
  })
  taskCenter.registerSource('plan', () => {
    const out: TaskEntry[] = []
    for (const { sessionId, proposal } of listAllProposals(300)) {
      const mapped =
        proposal.status === 'approved'
          ? 'completed'
          : proposal.status === 'rejected' || proposal.status === 'cancelled'
            ? 'cancelled'
            : 'pending'
      out.push({
        id: 'plan:' + sessionId + ':' + proposal.id,
        kind: 'plan',
        refId: proposal.id,
        sessionId,
        title: proposal.title,
        status: mapped,
        revision: 1,
        createdAt: proposal.createdAt,
        updatedAt: proposal.updatedAt,
      })
    }
    return out
  })
  for (const definition of botToolDefinitions(bots, botItems, automations, connectors, workers)) {
    registry.register(definition)
  }
  // bot 导入（P3）：只读 reader + plan + apply；automation 默认暂停。
  const importer = new BotImportService({
    createBot: (input) => bots.create({ name: input.name, ...(input.purpose === undefined ? {} : { purpose: input.purpose }) }),
    updateSoul: (botId, text) => {
      bots.updateSoul(botId, text)
    },
    updateMemory: (botId, text) => {
      bots.updateMemory(botId, text)
    },
    createSkill: (input) => {
      skills.create({
        name: input.name,
        description: input.description,
        instruction: input.instruction,
      })
    },
    createAutomation: (input) => {
      automations.create({
        botId: input.botId,
        name: input.name,
        kind: input.kind,
        ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
        prompt: input.prompt,
        enabled: false,
      })
    },
    importConnector: (input) => {
      connectors.importRecord({
        botId: input.botId,
        service: input.service as never,
        name: input.name,
        config: input.config,
      })
    },
  })
  const rooms = new BotRoomService({
    homeChat: (botId) => {
      try {
        return bots.homeChat(botId).sessionId
      } catch {
        return undefined
      }
    },
    prompt: async (sessionId, text) => {
      await sessions.prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text }] })
    },
    isRunning: (sessionId) => sessions.isRunning(sessionId),
    finalText: (sessionId) => sessions.finalText(sessionId),
    botName: (botId) => {
      try {
        return bots.get(botId).name
      } catch {
        return undefined
      }
    },
  })
  // 备份恢复后重建 bot 域内存索引（文件已恢复，服务实例复用）。
  const reloadBots = async (): Promise<void> => {
    bots.reload()
    botItems.reload()
    automations.reload()
    await connectors.reload()
    rooms.reload()
    workers.reload()
  }
  // 子智能体服务：subagent RPC 与模型可调用的 task 工具共用同一份，
  // 避免两个实例各自订阅事件流 / 维护父子目录。
  const subagents = new SubagentService(sessions)
  subagents.setTaskCenter(taskCenter)
  // C-10：全局并发上限热读 settings `agent-subagents.maxConcurrent`；父会话上限取预设 `subagents.maxConcurrent`。
  subagents.setMaxConcurrentProvider(() => {
    const value = settings.value<{ maxConcurrent?: unknown }>('agent-subagents').maxConcurrent
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 64 ? Math.floor(value) : undefined
  })
  subagents.setParentMaxConcurrentResolver((parentSessionId) => presetConfigOf(parentSessionId)?.subagents?.maxConcurrent)
  subagentsRef = subagents
  // G-8：模型侧 subagent / send_message / list_agents 工具与 task 共用同一个 SubagentService。
  registerSubagentModelTools(registry, { subagents, sessions, maxDepth: subagentMaxDepth })
  // 侧栏工作区分组按「最近活跃」倒序：workspace 输出前用会话 updatedAt 排序。
  workspace.setSessionOrderSource((sessionId) => sessions.updatedAtOf(sessionId))

  // 目标变更事件同样要进会话事件流（session.history 才看得到审计对）。
  setGoalSessionEventSink((sessionId, type, data) => sessionsRef?.appendExternal(sessionId, type, data))

  // 其余新域服务：plans / tasks 是会话级数据。
  // （SubagentService 由 methods/subagents.ts 内部构造，复用 sessions 的 executor；
  //   工具权限是 services/toolPermissions.ts 的模块级函数，不建实例。）
  const plans = serviceCtors.plans === undefined ? undefined : new serviceCtors.plans()
  plansRef = plans
  const tasks = serviceCtors.tasks === undefined ? undefined : new serviceCtors.tasks()

  await registerAllMethods({
    settings,
    credentials,
    llm,
    sessions,
    workspace,
    agentPresets,
    presetGovernance: presetGovernanceRef,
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
    subagents,
    scheduler,
    triggers,
    advisorySync,
    tools: registry,
    bots,
    botItems,
    automations,
    connectors,
    workers,
    rooms,
    importer,
    reloadBots,
  })

  // 审批回执落地：`/api/respond` 的 client-response 交回 PlanService
  // （审批帧的 rpcId 由它登记，传输层不自行判断「是不是待答帧」）。
  const serverToken = process.env.WEXORA_SERVER_TOKEN?.trim()
  // 把 token 落盘（0600），壳复用已在跑的后端时靠它注入 Authorization。
  // 失败只警告：token 校验仍然生效，只是复用场景需要重启壳。
  if (serverToken !== undefined && serverToken.length > 0) {
    try {
      const dir = dataDir()
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'server-token'), serverToken, { mode: 0o600 })
    } catch (error) {
      console.warn('[wexora-server] 写入 server-token 失败：', error)
    }
  }
  const disposeCrashHandlers = installCrashHandlers()
  const server = createServer({
    host,
    port,
    // P4-15：健康检查带版本与依赖状态（壳探活 / 运维面板用）。
    health: {
      version: HOST_VERSION,
      dependencies: () => ({
        sessions: sessions.list().items.length,
        workflows: workflows.list().length,
        scheduler: scheduler.list().schedules.length,
        subagents: 'ok',
      }),
      // P5-4：深度探针。只报告状态，不因为探针失败把 live / ready 打成 false。
      probes: async () => {
        const disk = (() => {
          try {
            const stats = fs.statfsSync(dataDir())
            const free = Number(stats.bavail) * Number(stats.bsize)
            const total = Number(stats.blocks) * Number(stats.bsize)
            const freeRatio = total > 0 ? free / total : 1
            return {
              ok: total <= 0 || freeRatio >= 0.05,
              freeBytes: free,
              totalBytes: total,
              freeRatio,
            }
          } catch (error) {
            // 平台不支持 statfs 时不当作故障。
            return { ok: true, error: error instanceof Error ? error.message : String(error) }
          }
        })()
        // 插件市场已移除：健康探针保留同形字段（tracked=0），避免依赖
        // `/api/health` 形状的壳 / 回归脚本失效。
        const plugins = { ok: true, tracked: 0, poor: [] as string[], crashes: 0 }
        const scheduleStatus = scheduler.status()
        const scheduleProbe = {
          ok: scheduleStatus.overdue === 0 || scheduleStatus.retrying > 0,
          ...scheduleStatus,
        }
        const selection = llm.defaultSelection()
        const model =
          selection === undefined
            ? { ok: false, provider: '', model: '', apiKeyConfigured: false, reason: 'no-default-model' }
            : (() => {
                const route = llm.resolveRoute(selection.provider)
                return {
                  ok: route.apiKey !== undefined && route.apiKey.length > 0,
                  provider: selection.provider,
                  model: selection.model,
                  baseURL: route.baseURL,
                  apiKeyConfigured: route.apiKey !== undefined && route.apiKey.length > 0,
                }
              })()
        return { disk, plugins, scheduler: scheduleProbe, model }
      },
    },
    triggers: { fire: (id, inputs) => triggers.fire(id, inputs) },
    webhooks: {
      handle: async (token, body, headers) => {
        const signature =
          typeof headers['x-wexora-signature'] === 'string' ? headers['x-wexora-signature'] : undefined
        const run = await automations.triggerWebhook(token, body, signature)
        return { status: 200, body: { ok: true, runId: run.id, status: run.status } }
      },
    },
    connectors: {
      ingestHttp: (id, body, headers) => connectors.ingestHttp(id, body, headers),
    },
    shares: { get: (token) => sessions.shared(token) },
    sessionExport: {
      prepare: ({ sessionId, includeDescendants, format }) =>
        sessions.exportBundle(sessionId, { includeDescendants, format }),
    },
    muxBaseline: { frames: () => [...sessions.muxBaselineFrames(), ...jobs.sessionJobsFrames()] },
    // 终端：右侧面板的 cmd 风格 shell。审批与 agent 执行命令同一套模型——
    // 会话访问模式为「完全权限」时直接开，否则要求先授权。
    terminal: {
      open: (input) => {
        const sessionId = input.sessionId ?? ''
        const accessMode = sessionId.length > 0 ? getSessionAccessMode(sessionId) : undefined
        if (
          accessMode !== 'danger-full-access' &&
          !isApproved('run_command', sessionId.length > 0 ? sessionId : undefined)
        ) {
          throw Object.assign(
            new Error('Command execution requires approval (switch session to full access or authorize run_command)'),
            { code: 'needs-approval' },
          )
        }
        const cwd = input.cwd ?? (sessionId.length > 0 ? sessions.cwdOf(sessionId) : '') ?? ''
        const kind =
          input.shell === 'powershell' || input.shell === 'pwsh' || input.shell === 'bash'
            ? input.shell
            : undefined
        const session = createShellSession({
          cwd,
          ...(kind === undefined ? {} : { shell: kind }),
        })
        return { id: session.id, shell: session.shell, cwd: session.cwd }
      },
      write: (id, data) => getShellSession(id)?.write(data),
      resize: (id, cols, rows) => getShellSession(id)?.resize(cols, rows),
      interrupt: (id) => getShellSession(id)?.interrupt(),
      close: (id) => closeShellSession(id),
      onData: (id, listener) => getShellSession(id)?.onData(listener) ?? (() => {}),
      onExit: (id, listener) => getShellSession(id)?.onExit(listener) ?? (() => {}),
    },
    ...(serverToken === undefined || serverToken.length === 0 ? {} : { token: serverToken }),
    ...(plans === undefined
      ? {}
      : {
          responses: {
            respond: (message: ClientResponse) => plans.respond(message),
          },
        }),
  })
  startupProfiler.mark('methods:registered')
  server.listen(port, host, () => {
    startupProfiler.mark('server:listening')
    // P5-7：启动归因。慢段（> WEXORA_STARTUP_SLOW_MS，默认 500ms）在日志里标出来，
    // 便于回归时定位是哪一段变慢了。
    const profile = startupProfiler.snapshot()
    const slow = profile.slowStages.length === 0 ? '' : `（慢段：${profile.slowStages.join('、')}）`
    console.log(
      `[wexora-server] 启动完成 ${profile.totalMs}ms${slow}\n` +
        profile.stages.map((stage) => `    ${stage.name.padEnd(20)} +${stage.durationMs}ms`).join('\n'),
    )
    console.log(`[wexora-server] 监听 http://${host}:${port}`)
    console.log(`[wexora-server] 工具：${registry.list().length} 个（含 MCP）`)
    // 市场改为按需加载（打开「MCP 与技能」页才请求），避免冷启动抢占带宽与 CPU。
    // 后台探测上次握手失败 / 工具清单为空的 MCP 服务器，让市场连接重启后自动生效。
    setTimeout(() => mcp.probeUninitialized(), 1200).unref()
  })

  const shutdown = (signal: string): void => {
    console.log(`[wexora-server] 收到 ${signal}，关闭中…`)
    closeBrowser()
    void mcp.closeAll().catch(() => undefined)
    void jobs.shutdown().catch(() => undefined)
    scheduler.stop()
    triggers.stop()
    advisorySync.stop()
    skills.stopWatcher()
    disposeCrashHandlers()
    subagents.dispose()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch((error: unknown) => {
  console.error('[wexora-server] 启动失败：', error)
  process.exit(1)
})
