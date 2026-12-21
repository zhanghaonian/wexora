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
import { SessionService, type LlmExecutor, type SessionEnhancements, type SessionTitleGenerator } from './services/sessions.js'
import { AgentPresetService } from './services/agent-presets.js'
import { GoalService, setGoalSessionEventSink } from './services/goals.js'
import { SkillService } from './services/skills.js'
import { McpService } from './services/mcp.js'
import { JobService } from './services/jobs.js'
import { WorkflowService } from './services/workflows.js'
import { ToolRegistry, runWithToolRoot } from './tools/registry.js'
import {
  checkExecutionGate,
  grantApproval,
  restoreSessionAccessModes,
  runWithAccessModeSession,
} from './services/toolPermissions.js'
import { filterTools } from './services/memory.js'
import { setPlanSessionEventSink } from './services/plans.js'
import { TODO_TOOL, setTodoSessionEventSink, runWithTodoSession, todoService } from './services/todos.js'
import { QUESTION_TOOL, runWithQuestionSession, getCurrentQuestionSession, questionService } from './services/questions.js'
import { registerAllMethods } from './methods.js'
import { PluginMarketService } from './services/pluginMarket.js'
import { PluginWebServerService } from './services/pluginWebServer.js'
import { registerPluginMarketMethods } from './methods/pluginMarket.js'
import { eventBus } from './services/events.js'
import { auditLog } from './services/audit.js'
import { compileSchema, objectNode } from './settings/schema.js'
import type { ClientResponse } from './rpc/protocol.js'
import { chat, chatStream } from './llm/executor.js'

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

async function main(): Promise<void> {
  const host = process.env.WEXORA_SERVER_HOST ?? '127.0.0.1'
  const port = envNumber('WEXORA_SERVER_PORT', 8000)

  // 清理上次异常退出 / rename 失败残留的 `.*.tmp`，避免下次写撞上仍被占用的旧文件。
  cleanupStaleTmp(dataDir())

  const settings = new SettingsService()
  const credentials = new CredentialsService()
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

  const llm = new LlmService(settings, credentials)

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
    base: { provider: 'deepseek', model: 'deepseek-chat' },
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
  ]) {
    settings.register({
      ns,
      schema: compileSchema(objectNode()),
      base: {},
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
  // 外观偏好：官方 ThemeRuntime.adopt() 读 `preference` 字段；缺字段会得到
  // undefined 并抛「theme registry lost “undefined”」（每次启动必现）。
  settings.register({
    ns: 'ui-theme',
    schema: compileSchema(objectNode({ preference: { type: 'string', meta: {} } })),
    base: { preference: 'system' },
    applies: 'live',
  })
  // 工作流 LLM 选择（engine.ts 的 llm 节点用）；未配置时回退 deepseek。
  settings.register({
    ns: 'workflow',
    schema: compileSchema(objectNode({
      provider: { type: 'string', meta: {} },
      model: { type: 'string', meta: {} },
    })),
    base: { provider: 'deepseek', model: 'deepseek-chat' },
    applies: 'live',
  })

  const workspace = new WorkspaceService()
  const agentPresets = new AgentPresetService()
  const goals = new GoalService()
  const skills = new SkillService()
  // registryRef 提前声明：MCP 工具面变化时要重新注册到 agent 工具表。
  let registryRef!: ToolRegistry
  const mcp = new McpService(() => {
    void registryRef?.registerMcpTools()
  })
  const jobs = new JobService()

  // 统一的 LLM 调用入口（会话与工作流共用）。
  const runLlm = (provider: string, model: string, messages: Array<{ role: string; content: string }>, system?: string) => {
    const route = llm.resolveRoute(provider)
    const withSystem = system !== undefined && system.length > 0
      ? [{ role: 'system', content: system }, ...messages]
      : messages
    return chat({ provider, model, messages: withSystem, route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey } })
  }

  // 首轮回复后的会话标题生成（`dsh-session-title-llm` 的对齐实现）。
  // 异步执行、失败由 SessionService 静默回退到「用户首句前 40 字」。
  const generateSessionTitle: SessionTitleGenerator = async ({ text, provider, model }) => {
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
    )
    // 模型未必遵守字数要求（实测可能整句返回），这里兜底：取首行、去引号、截断到 16 字。
    const firstLine = reply.text.trim().split(/\r?\n/)[0]?.trim() ?? ''
    return firstLine.replace(/^[「『"'“']+|[」』"'”']+$/g, '').slice(0, 16)
  }

  // 工具注册中心与工作流互相引用，用延迟绑定打破循环。
  // plans 也在之后构造，checkpoint 的审批等待同样延迟绑定。
  let plansRef: import('./services/plans.js').PlanService | undefined
  const workflows = new WorkflowService({
    tools: { run: (name, args) => registryRef.run(name, args) },
    llm: {
      chat: async (messages, system) => {
        // 工作流 LLM 可配置：settings 里 workflow.provider / workflow.model
        // 未提供时回退 deepseek/deepseek-chat（既有行为）。
        const view = settings.view('workflow')
        const raw = view.value as Record<string, unknown>
        const provider = typeof raw.provider === 'string' && raw.provider.length > 0 ? raw.provider : 'deepseek'
        const model = typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : 'deepseek-chat'
        const reply = await runLlm(provider, model, messages, system)
        return reply.text
      },
    },
    waitForDecision: async (runId, node) => {
      // 没有 PlanService（精简装配）或找不到会话时用节点默认决策。
      let sessionId: string | undefined
      try { sessionId = workflows.getRun(runId).sessionId } catch { /* run 记录尚未落库 */ }
      if (plansRef === undefined || sessionId === undefined || sessionId.length === 0) return node.default_decision
      const approve = node.options.find((option) => option.kind === 'approve')?.id
      const approval = plansRef.requestApproval({
        sessionId,
        toolName: `workflow.checkpoint.${node.id}`,
        reason: `工作流节点「${node.id}」等待人工决策`,
      })
      const outcome = await plansRef.waitForApproval(approval.approvalId)
      return outcome === 'allowed-once' && approve !== undefined ? approve : node.default_decision
    },
  })
  const registry = new ToolRegistry(skills, mcp, jobs, workflows)
  registryRef = registry
  void registry.registerMcpTools().catch(() => undefined)
  // 任务板与问答：todo_write / ask_user_question。
  // register 内部会 allowTool（两者都无需审批）。
  registry.register(TODO_TOOL)
  registry.register(QUESTION_TOOL)

  // ---------------------------------------------------------- 插件市场（真实安装）
  // 下载 / 解压到 <dataDir>/plugins/<id>/，host 端用 cordis Context 加载，
  // client 端由 pluginMarket.bundle 下发给浏览器。方法注册自包含在本模块。
  // 插件是可选能力：初始化失败只记录日志，不阻断后端启动。
  let pluginMarket: PluginMarketService | undefined
  // 框架 `webServer` 兼容面：先建实例，listen 后回填真实端口；插件注册的路由
  // 由 createServer 在内置端点未命中时消费（见 services/pluginWebServer.ts）。
  const pluginWebServer = new PluginWebServerService()
  pluginWebServer.host = host
  try {
    pluginMarket = await PluginMarketService.open({
      tools: { register: (tool) => registry.register(tool as any) },
      events: { publish: (method, payload) => eventBus.publishHost(method, payload) },
      webServer: pluginWebServer,
    })
    registerPluginMarketMethods(pluginMarket)
  } catch (error) {
    console.error('[wexora-server] 插件市场未启用：', error)
  }

  // ---------------------------------------------------------- 新域服务（可选模块）
  // 先装载类：memory 必须早于 SessionService 构造（它的提示注入回调要进
  // enhancements）；plans / tasks 无依赖，随后构造即可。
  const serviceCtors = await loadOptionalServiceCtors()

  let sessionsRef: SessionService | undefined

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
        const sessionId = getCurrentQuestionSession()
        const fact = memory.remember({
          text,
          scope: 'global',
          tags: Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === 'string') : [],
          source: sessionId === undefined ? 'agent' : `agent:${sessionId}`,
        })
        return { output: { id: fact.id }, content: `已记住：${text.slice(0, 120)}` }
      },
    })
  }

  const executor: LlmExecutor = {
    chatStream: async function* (request) {
      const route = llm.resolveRoute(request.provider)
      yield* chatStream({
        provider: request.provider,
        model: request.model,
        messages: request.messages,
        signal: request.signal,
        route: { api: route.api, baseURL: route.baseURL, apiKey: route.apiKey },
        ...(request.tools === undefined ? {} : { tools: request.tools }),
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      })
    },
  }

  // 工具权限闸门（services/toolPermissions.ts）：白名单 / 拒绝 / 审批三级。
  // 拦下时抛错，SessionService 会把它落成 isError 的 tool/result 事件。
  const enhancements: SessionEnhancements = {
    skillsPrompt: (text, workspacePath) => skills.buildPrompt(text, workspacePath),
    agentPreset: (sessionId) => {
      const id = sessionsRef?.agentPresetOf(sessionId)
      if (id === undefined) return undefined
      try {
        return agentPresets.read(id).content
      } catch {
        return undefined
      }
    },
    tools: {
      // 需审批的工具不直接失败：发 `approval/requested` 帧、挂起本轮等人在
      // 卡片上点允许 / 拒绝，然后再决定放不放行（审批服务与框架同一套帧）。
      run: async (sessionId, name, args) => {
        // 会话级工具（todo_write / ask_user_question）通过 AsyncLocalStorage
        // 拿到所属会话；问答还要一个可中止信号（点「停止」时让挂起的提问落地）。
        const gate = checkExecutionGate(name, sessionId, args)
        if (!gate.ok) {
          if (gate.code === 'TOOL_APPROVAL_REQUIRED' && plans !== undefined) {
            const reason = typeof gate.details?.reason === 'string' ? gate.details.reason : undefined
            const approval = plans.requestApproval({ sessionId, toolName: name, reason, arguments: args })
            const outcome = await plans.waitForApproval(approval.approvalId)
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
        return runWithAccessModeSession(sessionId, () =>
          runWithQuestionSession(sessionId, () =>
            runWithTodoSession(sessionId, () => runWithToolRoot(toolRoot, () => registry.run(name, args))),
          ),
        )
      },
    },
    // 技能自带的 allowed-tools 收缩本轮工具面（全部命中技能都写了才约束）。
    toolList: (text: string, workspacePath?: string) => filterTools(registry.list(), skills.allowedToolsFor(text, workspacePath)),
    // 新一轮开始：清掉上一轮的 todos 投影（框架的生命周期）。
    onTurnStart: (sessionId) => todoService.clearOnTurnStart(sessionId),
    // 取消回合：撤销挂起的问答 / 审批，避免工具循环等到超时。
    // 用 plansRef 而不是 plans：enhancements 构造时 plans 还没初始化。
    onCancel: (sessionId) => {
      questionService.cancel(sessionId)
      plansRef?.cancelAllForSession?.(sessionId)
    },
  }
  if (memory !== undefined) {
    // 记忆提示注入：sessions.ts 需要 `memoryPrompt(sessionId, text, workspaceId)`
    // 钩子才会真正调用（与 `skillsPrompt` 并列）；未支持时该键被忽略，
    // 不影响现有行为。见交付说明里的待办。
    ;(enhancements as SessionEnhancements & {
      memoryPrompt?: (sessionId: string, text: string, workspaceId?: string) => string
    }).memoryPrompt = (sessionId, text, workspaceId) =>
      memory.buildPrompt({ sessionId, text, ...(workspaceId === undefined ? {} : { workspaceId }) })
  }

  // 计划 / 审批事件同步落进会话事件流（session.history 才看得到审计对）。
  setPlanSessionEventSink((sessionId, type, data) => sessionsRef?.appendExternal(sessionId, type, data))
  // 任务板：todo/write 同样要进会话事件流。
  setTodoSessionEventSink((sessionId, type, data) => sessionsRef?.appendExternal(sessionId, type, data))

  const sessions = new SessionService(
    executor,
    enhancements,
    // 默认模型：优先设置里选的（前提是它已登记），否则取第一个已登记可用的
    // route。实在没有才回退 deepseek —— 那种情况下对话页会提示「请先选择模型」。
    () => {
      const value = settings.value<{ provider?: string; model?: string; reasoningEffort?: string }>('agent-default-model')
      if (typeof value.provider === 'string' && typeof value.model === 'string' && llm.registered(value.provider)) {
        return {
          provider: value.provider,
          model: value.model,
          ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}),
        }
      }
      return llm.defaultSelection() ?? { provider: 'deepseek', model: 'deepseek-chat' }
    },
    // 新会话挂到工作区，侧栏的工作区分组才有内容。
    (workspaceId, sessionId) => workspace.attachSession(workspaceId, sessionId),
    // 会话带工作区目录：框架的 composer 靠 cwd 判断「已绑定」。
    (workspaceId) => workspace.get(workspaceId ?? 'default')?.path,
    // 首轮回复后异步生成中文标题（失败回退首句）。
    generateSessionTitle,
  )
  sessionsRef = sessions
  // 侧栏工作区分组按「最近活跃」倒序：workspace 输出前用会话 updatedAt 排序。
  workspace.setSessionOrderSource((sessionId) => sessions.updatedAtOf(sessionId))

  // 插件 host 树的后半服务：sessions / settings / llm / workspace / credentials。
  // 插件是可选能力，缺服务不阻断启动；能提供的都注入，减少「缺少宿主服务」误报。
  pluginMarket?.bindHostServices({
    settings,
    llm,
    sessions,
    workspace,
    credentials,
  })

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
    goals,
    skills,
    mcp,
    jobs,
    workflows,
    plans,
    tasks,
    memory,
    tools: registry,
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
  const server = createServer({
    host,
    port,
    webServer: pluginWebServer,
    ...(serverToken === undefined || serverToken.length === 0 ? {} : { token: serverToken }),
    ...(plans === undefined
      ? {}
      : {
          responses: {
            respond: (message: ClientResponse) => plans.respond(message),
          },
        }),
  })
  server.listen(port, host, () => {
    // 插件按 ctx.webServer.port / host 拼移动 API 地址，listen 后才能确定。
    pluginWebServer.port = (server.address() as { port: number }).port
    pluginWebServer.host = host
    console.log(`[wexora-server] 监听 http://${host}:${pluginWebServer.port}`)
    console.log(`[wexora-server] 工具：${registry.list().length} 个（含 MCP）`)
  })

  const shutdown = (signal: string): void => {
    console.log(`[wexora-server] 收到 ${signal}，关闭中…`)
    void mcp.closeAll()
    void jobs.shutdown()
    void pluginMarket?.dispose()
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
