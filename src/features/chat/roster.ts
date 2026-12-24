/**
 * 对话域 client bundle 名册（dsh.client 行的浏览器一侧）。
 *
 * 事实来源：各包 package.json 的 `dsh.client.inject` / `dsh.client.immediately`，
 * 以及 `lib/client.js` 顶部的 `inject = [...]`（服务名）。顺序为包依赖拓扑，
 * 与 dsh-web-app/cordis.patch.yml 的浏览器名册一致（去掉与对话域无关的 host 行）。
 *
 * 这些 `/client` 入口是 Host 以 classic script 下发的 loader-format bundle：
 * import 时调用 `window.__ModuleLoader__.load({ id, factory })` 注册自身。
 * 必须先由 `src/client/bootstrap.tsx` 的 `bootWexoraClient()` 安装门面。
 */

export interface ClientPluginDescriptor {
  /** 包名（=== 模块图 entry id）。 */
  id: string
  /** 服务级 inject（来自 client bundle 的 `inject` 数组）。 */
  inject: readonly string[]
  /** 是否 stage-one 预取（host 的 `dsh.client.immediately`）。 */
  immediately: boolean
  /** 动态 import 该包的 `./client` loader 入口。 */
  load: () => Promise<unknown>
}

export const CLIENT_GRAPH_REV = "wexora-chat-8"

export const UI_CLIENT_PLUGINS: readonly ClientPluginDescriptor[] = [
  {
    id: "@deepseek-ai/dsh-client-modules",
    inject: [],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-client-modules/client"),
  },
  {
    // dsh-web-app 名册里这一行写 inject:[webRuntime] + config.trustedHosts，
    // 那是 Host（node 半侧）依赖的服务，用来解析信任主机配置表达式。浏览器
    // 半侧的 client.js 实际 `inject = []`，本装配没有 Host，故置空。
    id: "@deepseek-ai/dsh-client-connection",
    inject: [],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-client-connection/client"),
  },
  {
    id: "@deepseek-ai/dsh-typert-registry",
    inject: [],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-typert-registry/client"),
  },
  {
    id: "@deepseek-ai/dsh-api-gateway",
    inject: ["typert","connection"],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-api-gateway/client"),
  },
  {
    id: "@deepseek-ai/dsh-api-remotes",
    inject: ["remote"],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-api-remotes/client"),
  },
  {
    // Wexora 自有插件：把 connection.rpc 包成官方设置页要的
    // connection.api.<命名空间>(对象负载) 形态（见该文件注释）。
    id: "@wexora/client-connection-api",
    inject: ["connection"],
    immediately: false,
    load: async () => {
      const mod = await import("@/features/models/connection-api")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-connection-api",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    id: "@deepseek-ai/dsh-client-runtime",
    inject: ["connection","typert","remote","remote.commands"],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-client-runtime/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-settings",
    inject: ["connection","remote"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-settings/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-locale",
    inject: ["slots","connection","remote","settingsScope"],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-client-locale/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-theme",
    inject: ["slots","locale","connection","remote","settingsScope"],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-client-ui-theme/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-layout",
    inject: ["slots","theme"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-layout/client"),
  },
  {
    // Wexora 页面层：把「智能体 / 机器人 / MCP 与技能」做成整片页面
    // （挂 dsh 的 shell.overlay）。必须排在 ui-layout 之后 —— 它声明了
    // shell.overlay 插槽。
    id: "@wexora/client-pages",
    inject: ["slots","locale"],
    immediately: false,
    load: async () => {
      const mod = await import("@/features/pages/plugin")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-pages",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // 顺序对齐 dsh-web-app 浏览器名册：ui-renderer 在 ui-layout 之后。
    // inject 是 cordis 的“服务依赖”，不是包名：bundle 的 client.js 自带
    // `inject = ["slots","sessions"]`，由 ctx.plugin() 直接读取；这里只做镜像，
    // 不写包名（写包名会被 cordis 当成服务名而永远等不到）。
    id: "@deepseek-ai/dsh-client-ui-renderer",
    inject: ["slots","sessions"],
    immediately: true,
    load: () => import("@deepseek-ai/dsh-client-ui-renderer/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-conversation",
    inject: ["slots","layout","sessions","workspaces","locale","connection","remote","settingsScope","conversationEvents","conversationViews"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-conversation/client"),
  },
  {
    // Wexora 自绘会话头补件：详情 / 更多 / 侧栏按钮 + Agent Bridge 占位视图。
    // 必须排在 ui-conversation 之后：它追加注册 conversation.session.header.utilities
    // 与 conversation.view，两者由 ui-conversation 的头部 / session 条目声明。
    id: "@wexora/client-chat-chrome",
    inject: ["slots","layout","connection","locale","sessions"],
    immediately: false,
    load: async () => {
      const mod = await import("./chrome")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-chrome",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // 粘贴图片到输入框（P7-03）：落盘为附件，插入 attachment:// 标记。
    id: "@wexora/client-chat-attachment-paste",
    inject: ["connection","sessions"],
    immediately: false,
    load: async () => {
      const mod = await import("./attachment-paste")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-attachment-paste",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // Wexora 预览器：对话区右侧面板，把文件链接 / 产出文件点击接管成应用内预览。
    // 排在 ui-conversation 之后（要补丁 workspaces.openPath，并注册 shell.overlay）。
    id: "@wexora/client-preview",
    inject: ["slots","connection","workspaces","sessions","layout","conversationEvents"],
    immediately: false,
    load: async () => {
      const mod = await import("@/features/preview/plugin")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-preview",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    id: "@deepseek-ai/dsh-client-ui-tool",
    inject: ["slots","connection"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-tool/client"),
  },
  {
    // Wexora「过程组」：同一步的 reasoning + 工具调用收进可折叠组，
    // 回合结束后默认折叠，只留结论；运行中默认展开。
    id: "@wexora/client-chat-process-group",
    inject: ["slots","connection","locale","sessions"],
    immediately: false,
    load: async () => {
      const mod = await import("./process-group")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-process-group",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // Wexora 会话访问模式：composer 输入框内的三档 chip（仅可查看 /
    // 工作区内修改 / 完全权限），对齐 0.2.3 的访问模式菜单。
    // 必须排在 ui-conversation 之后：它占用 conversation.input.left 声明。
    id: "@wexora/client-chat-access-mode",
    inject: ["slots","connection"],
    immediately: false,
    load: async () => {
      const mod = await import("./access-mode")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-access-mode",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // Wexora 模板库：输入框下方的分类模板面板（PPT / Word / Excel）。
    // 必须排在 ui-conversation 之后：它占用 conversation.composer.dock 声明。
    id: "@wexora/client-chat-template-dock",
    inject: ["slots","connection"],
    immediately: false,
    load: async () => {
      const mod = await import("./template-dock")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-template-dock",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // 输入框上方的下拉菜单（工作区 / 模型 / 访问模式）向上展开，避免盖住输入框。
    id: "@wexora/client-chat-menu-direction",
    inject: [],
    immediately: false,
    load: async () => {
      const mod = await import("./menu-direction")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-menu-direction",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // 对话里的「交付物」卡片：回合结束后从结论提取产出文件，点击用右侧预览打开。
    id: "@wexora/client-chat-deliverable-card",
    inject: ["slots"],
    immediately: false,
    load: async () => {
      const mod = await import("./deliverable-card")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-deliverable-card",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // 已有消息状态下的 Agent 预设选择器（空会话用框架自带的 hero 选择器）。
    id: "@wexora/client-chat-preset-button",
    inject: ["slots","connection"],
    immediately: false,
    load: async () => {
      const mod = await import("./preset-button")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-preset-button",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // 顺序对齐 dsh-web-app 浏览器名册：ui-cordis 紧跟在 ui-tool 之后。
    // 它的 cordis fiber inject 是服务名（slots / locale / inputTriggers / remote /
    // remote.dynamicCordisRunner / dynamicCordisRunner），不是包名；由 bundle
    // 自带，ctx.plugin() 会读取。依赖 dsh-cordis-client-runner（bootstrap 装载）。
    id: "@deepseek-ai/dsh-client-ui-cordis",
    inject: ["slots","locale","inputTriggers","remote","remote.dynamicCordisRunner","dynamicCordisRunner"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-cordis/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-sidebar",
    inject: ["slots","layout","sessions","workspaces","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-sidebar/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-workspace",
    inject: ["slots","sessions","workspaces","locale","connection"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-workspace/client"),
  },
  {
    // Wexora 自研工作区选择器。必须排在 ui-workspace 之后：它占用
    // ui-workspace 声明的两个 directoryFlow 子 slot（hero 空态 +
    // 侧栏「工作区」区头），让框架自己渲染「添加工作区」入口。
    id: "@wexora/client-chat-workspace",
    inject: ["slots"],
    immediately: false,
    load: async () => {
      const mod = await import("./workspace")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-chat-workspace",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // 首次引导弹框的桥：把 locale / theme / sessions / workspaces / settingsScope
    // 包成 window.__wexoraOnboarding，供 ChatDomain 里的弹框调用；并订阅会话
    // 完成事件播放提示音。不注册 UI 插槽，不影响现有界面。
    id: "@wexora/client-onboarding",
    inject: ["connection","locale","theme","sessions","workspaces","settingsScope","slots"],
    immediately: false,
    load: async () => {
      const mod = await import("@/features/onboarding/plugin")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-onboarding",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    id: "@deepseek-ai/dsh-client-ui-deliverables",
    inject: ["slots","locale","conversationEvents","connection"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-deliverables/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-plan",
    inject: ["slots","remote","remote.commands","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-plan/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-user-questions",
    inject: ["slots","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-user-questions/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-jobs",
    inject: ["sessions","slots","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-jobs/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-input-trigger",
    inject: ["sessions","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-input-trigger/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-subagent",
    inject: ["sessions","slots","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-subagent/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-attachment",
    inject: ["slots"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-attachment/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-message-feedback",
    inject: ["slots","remote","remote.messageFeedback","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-message-feedback/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-commands",
    inject: ["inputTriggers","sessions","remote","remote.commands","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-commands/client"),
  },
  {
    // 实际 client bundle 的 inject 是服务名（见该包 lib/client.js 的
    // `const inject = ["commandUi","connection","locale","sessions","slots","remote"]`），
    // 不是包名；commandUi 由 ui-commands 提供，slots 由 runtime 提供。
    id: "@deepseek-ai/dsh-client-ui-model-selection",
    inject: ["commandUi","connection","locale","sessions","slots","remote"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-model-selection/client"),
  },
  {
    // 官方「通用设置」分区 + 设置弹窗外壳（settings.trigger/header/close/
    // action、sidebar.settings）。order 0，排在「模型」之前。
    id: "@deepseek-ai/dsh-client-ui-settings-general",
    inject: ["slots","locale","connection","settingsScope"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-settings-general/client"),
  },
  {
    // 官方「模型」分区：提供商卡片 + API 密钥 + 获取可用模型，
    // 数据来自 host 的 llm./credentials./settings. 命名空间（由
    // @wexora/client-connection-api 装配）。
    id: "@deepseek-ai/dsh-client-ui-settings-models",
    inject: ["slots","locale","connection","remote","settingsScope","settingsSchema"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-settings-models/client"),
  },
  {
    // 官方「Agent 预设」分区（order 20，排在模型之后）。
    id: "@deepseek-ai/dsh-client-ui-agent-preset",
    inject: ["slots","locale","connection","remote","settingsScope"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-agent-preset/client"),
  },
  {
    // 官方「权限预设」：会话级工具权限投影（commandUi / sessions / settingsSchema）。
    id: "@deepseek-ai/dsh-client-ui-permission-presets",
    inject: ["commandUi","sessions","slots","locale","connection","remote","settingsScope","settingsSchema"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-permission-presets/client"),
  },
  {
    // 官方「目标」条：会话目标进度 + 远程 goals 命名空间。
    id: "@deepseek-ai/dsh-client-ui-goal",
    inject: ["slots","sessions","remote","remote.goals","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-goal/client"),
  },
  {
    // 官方「轨迹」：会话历史事件回放（sessionHistory 由 connection 提供）。
    id: "@deepseek-ai/dsh-client-ui-trajectory",
    inject: ["slots","sessionHistory"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-trajectory/client"),
  },
  {
    // 官方「工作流运行」：conversationEvents 注册 + 会话内运行卡片。
    id: "@deepseek-ai/dsh-client-ui-workflow-run",
    inject: ["conversationEvents","slots","sessions","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-workflow-run/client"),
  },
  {
    // 官方品牌（仅 DSH_CLIENT_BUILD_PROFILE=official 时非空转）。
    id: "@deepseek-ai/dsh-client-ui-brand-official",
    inject: ["slots"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-brand-official/client"),
  },
  {
    // 目录选择器：浏览器内浏览（workspaces 提供目录列表）。
    id: "@deepseek-ai/dsh-client-ui-directory-picker-browse",
    inject: ["slots","workspaces","locale"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-directory-picker-browse/client"),
  },
  {
    // 目录选择器：调用宿主原生对话框。
    id: "@deepseek-ai/dsh-client-ui-directory-picker-native",
    inject: ["slots","workspaces"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-directory-picker-native/client"),
  },
  {
    // Wexora 智能体域（src/features/agent）：把 plans / tasks / tools /
    // toolPermissions / memory 五个新域接到客户端装配里。
    // inject 是服务名（connection / locale），不是包名。
    id: "@wexora/client-agent",
    inject: ["slots","connection","locale"],
    immediately: false,
    load: async () => {
      const mod = await import("@/features/agent/client")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-agent",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    // Wexora「MCP 与技能」域（src/features/mcp-skills）：文案 + 侧栏入口下方的
    // 页面注入面（页面本体在 @wexora/client-pages 的 PageHost 里）。
    id: "@wexora/client-mcp-skills",
    inject: ["connection", "locale"],
    immediately: false,
    load: async () => {
      const mod = await import("@/features/mcp-skills/client")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-mcp-skills",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },

  {
    // Wexora bot 域（src/features/bots）：身份 / SOUL / MEMORY / Home Chat。
    // 侧栏 Bots 区由本插件自己挂到 regionArea（与 SidebarNav 同一手法）。
    id: "@wexora/client-bots",
    inject: ["connection","locale","sessions","workspaces"],
    immediately: false,
    load: async () => {
      const mod = await import("@/features/bots/client")
      window.__ModuleLoader__?.load({
        id: "@wexora/client-bots",
        factory: () => mod as unknown as Record<string, unknown>,
      })
    },
  },
  {
    id: "@deepseek-ai/dsh-client-ui-reference",
    inject: ["inputTriggers","locale","remote","remote.fileReferences","remote.sessionReferenceResolver"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-reference/client"),
  },
  {
    id: "@deepseek-ai/dsh-client-ui-skill",
    inject: ["inputTriggers","connection","sessions","slots","locale","remote"],
    immediately: false,
    load: () => import("@deepseek-ai/dsh-client-ui-skill/client"),
  },
]

/** 静态平台模块（不进入模块图，由 staticModules 种子提供）。 */
export const STATIC_PLATFORM_MODULES = [
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives",
] as const

/** 名册里的全部 entry id（模块图 / cordis patch 用）。 */
export const CLIENT_ENTRY_IDS: readonly string[] = UI_CLIENT_PLUGINS.map((row) => row.id)
