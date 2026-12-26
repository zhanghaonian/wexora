/**
 * Wexora 智能体域（agent）的 RPC 契约表。
 *
 * 这是「前端门面」与「后端 methods.ts」之间的唯一事实来源，且**与后端事实源
 * 严格一致**：表里的每个 wire 方法都对应一个已注册的后端 handler，反之亦然。
 * 任何一端改名都要同步改这里，否则调用即 `unknown-method`。
 *
 * 后端注册点：
 *   - plans / tasks：`server/src/methods/agentExtras.ts`
 *     （plan.start/get/current/history/addItem/updateItem/removeItem/
 *      replaceItems/approve/reject/cancel；task.list/history/create/update/
 *      setStatus/remove/replace）
 *   - tools / toolPermissions：`server/src/methods/tools.ts`
 *     （tool.list/get/setEnabled；toolPermission.list/get/set/reset/describe）
 *   - memory：`server/src/methods/memory.ts`
 *     （memory.list/get/remember/forget/update/search/prompt/sessionState/
 *      resetStats）
 *
 * 命名空间用复数（对齐框架的 `connection.api.agentPresets`），wire 方法名用单数
 * 前缀（对齐 `agentPreset.*`）；`memory` 单复数同形。门面键与 wire 方法的后缀
 * 同名，因此 `agentApi.call(namespace, key)` 拼出的 endpoint 与契约表一致。
 *
 * 注意：`subagent.*` / `goal.*` / `approval.*` 不在此表 —— 前两者由官方包或
 * `methods/subagents.ts` 提供，后者是 plan 域的审批帧；本表只覆盖 Wexora 自研的
 * plans / tasks / tools / toolPermissions / memory 五个域。
 */

/** 一个 unary 方法的门面：`(payload, signal?) => { result }`。 */
export type AgentUnaryMethod = (payload: unknown, signal?: AbortSignal) => Promise<{ result: any }>

/** 命名空间 → 方法名 → wire 方法名。 */
export const AGENT_API_NAMESPACES = {
  /** 计划：会话级的执行计划（plans 域，后端 `agentExtras.ts`）。 */
  plans: {
    start: 'plan.start',
    get: 'plan.get',
    current: 'plan.current',
    history: 'plan.history',
    addItem: 'plan.addItem',
    updateItem: 'plan.updateItem',
    removeItem: 'plan.removeItem',
    replaceItems: 'plan.replaceItems',
    approve: 'plan.approve',
    reject: 'plan.reject',
    cancel: 'plan.cancel',
    dag: 'plan.dag',
    checkpoint: 'plan.checkpoint',
    answerCheckpoint: 'plan.answerCheckpoint',
    reviewContext: 'plan.reviewContext',
    reviewSave: 'plan.reviewSave',
  },
  /** 任务：计划下的可勾选工作项（tasks 域，后端 `agentExtras.ts`）。 */
  tasks: {
    list: 'task.list',
    history: 'task.history',
    create: 'task.create',
    update: 'task.update',
    setStatus: 'task.setStatus',
    remove: 'task.remove',
    replace: 'task.replace',
  },
  /** 工具：agent 可用的工具清单与启停（tools 域，后端 `methods/tools.ts`）。 */
  tools: {
    list: 'tool.list',
    get: 'tool.get',
    setEnabled: 'tool.setEnabled',
    groups: 'tool.groups',
    dryRun: 'tool.dryRun',
    diff: 'tool.diff',
    customCreate: 'customTool.create',
    customList: 'customTool.list',
    customRemove: 'customTool.remove',
    customRun: 'customTool.run',
    tokenUsage: 'tool.tokenUsage',
  },
  /** 工具权限：按工具的授权档位（toolPermissions 域，后端 `methods/tools.ts`）。 */
  toolPermissions: {
    list: 'toolPermission.list',
    get: 'toolPermission.get',
    set: 'toolPermission.set',
    reset: 'toolPermission.reset',
    describe: 'toolPermission.describe',
    templates: 'toolPermission.templates',
    applyTemplate: 'toolPermission.applyTemplate',
    listRules: 'toolPermission.listRules',
    setRule: 'toolPermission.setRule',
    suggestRule: 'toolPermission.suggestRule',
    removeRule: 'toolPermission.removeRule',
  },
  /** 网络出站策略（networkPolicy 域，后端 `methods/tools.ts`）。 */
  networkPolicy: {
    get: 'networkPolicy.get',
    set: 'networkPolicy.set',
  },
  /** 记忆：跨会话的长期记忆条目（memory 域，后端 `methods/memory.ts`）。 */
  memory: {
    list: 'memory.list',
    get: 'memory.get',
    remember: 'memory.remember',
    forget: 'memory.forget',
    update: 'memory.update',
    search: 'memory.search',
    prompt: 'memory.prompt',
    sessionState: 'memory.sessionState',
    resetStats: 'memory.resetStats',
    stats: 'memory.stats',
    merge: 'memory.merge',
    split: 'memory.split',
    promote: 'memory.promote',
    audit: 'memory.audit',
    prune: 'memory.prune',
    export: 'memory.export',
    import: 'memory.import',
    profile: 'memory.profile',
    extract: 'memory.extract',
    ingestDocument: 'memory.ingestDocument',
    ingestFile: 'memory.ingestFile',
    indexWorkspace: 'memory.indexWorkspace',
  },
} as const

export type AgentNamespace = keyof typeof AGENT_API_NAMESPACES

export type AgentNamespaceMethods<N extends AgentNamespace> = (typeof AGENT_API_NAMESPACES)[N]

/**
 * 命名空间 → wire 前缀。复数命名空间（`plans`）对应单数方法前缀（`plan.*`），
 * 与框架的 `connection.api.agentPresets` → `agentPreset.*` 同一路数。
 */
export const AGENT_NAMESPACE_PREFIX = Object.fromEntries(
  (Object.entries(AGENT_API_NAMESPACES) as Array<[AgentNamespace, Record<string, string>]>).map(
    ([namespace, methods]) => [namespace, Object.values(methods)[0].split('.')[0]],
  ),
) as Record<AgentNamespace, string>

/** 某个命名空间的门面形状（方法名 → unary 门面）。 */
export type AgentFacade<N extends AgentNamespace> = {
  [K in keyof AgentNamespaceMethods<N>]: AgentUnaryMethod
}

/**
 * 按 `method(endpoint)` 工厂把契约表展开成 `connection.api` 的命名空间对象。
 *
 * `method` 由调用方提供（`connection-api.ts` 与本域的 client 插件各有一个），
 * 保证两处装出来的门面完全同形。
 */
export function buildAgentFacades(
  method: (endpoint: string) => AgentUnaryMethod,
): { [N in AgentNamespace]: AgentFacade<N> } {
  const facades: Record<string, Record<string, AgentUnaryMethod>> = {}
  for (const [namespace, methods] of Object.entries(AGENT_API_NAMESPACES) as Array<
    [AgentNamespace, Record<string, string>]
  >) {
    const table: Record<string, AgentUnaryMethod> = {}
    for (const [name, endpoint] of Object.entries(methods)) table[name] = method(endpoint)
    facades[namespace] = table
  }
  return facades as { [N in AgentNamespace]: AgentFacade<N> }
}
