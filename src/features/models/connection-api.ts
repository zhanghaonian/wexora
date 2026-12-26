/**
 * 给 `connection` 挂上官方设置页要用的命名空间 API。
 *
 * `@deepseek-ai/dsh-client-ui-settings-models` / `-general` 会以
 * `connection.api.llm.providers({})`、`connection.api.settings.mutate({...})`
 * 这类「命名空间.方法(对象负载)」的形态调用；而 `dsh-client-connection` 的
 * `WebApiClient` 只有 `callUnary`（且方法表不含 settings/credentials/llm），
 * 通用出口是 `connection.rpc.call(channel, endpoint, payload)`。
 *
 * 这里按官方签名把 `rpc.call('/api', method, payload)` 包成
 * `{ result }` 形式（官方页面读 `response.result.ok` / `response.result.value`），
 * 一次性把 settings / credentials / llm / models 四个命名空间补齐。
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { buildAgentFacades } from '@/features/agent/api-namespaces'

export const inject = ['connection'] as const

interface RpcCall {
  (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown>
}

interface ConnectionLike {
  rpc?: { call: RpcCall }
  api?: unknown
}

/** 官方页面期望的返回形状：`{ rpcId, result }`；这里只保证 `result` 字段。 */
type UnaryResponse = { result: any }

export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionLike | undefined
  if (connection === undefined || typeof connection.rpc?.call !== 'function') {
    console.warn('[wexora] connection-api: connection.rpc 不可用，跳过命名空间 API 装配')
    return
  }
  const call = connection.rpc.call.bind(connection.rpc)
  const method = (endpoint: string) => {
    return async (payload: unknown, signal?: AbortSignal): Promise<UnaryResponse> => {
      const result = (await call('/api', endpoint, payload, signal)) as UnaryResponse['result']
      return { result }
    }
  }

  // 必须「合并」而不是替换：dsh-client-runtime 直接用
  // `connection.api.workspace.list / sessions.list / subagents.*` 等命名空间，
  // 替换成只有 settings/credentials/llm 的对象会让工作区与会话整条链失效。
  // 同理，原生 api 已经带有 settings / credentials / llm / agentPresets 命名空间
  // （含 `llm.models` 等本文件没有补的方法）；按命名空间逐层合并，避免覆盖掉
  // 原生方法（否则官方组件调 `connection.api.llm.models()` 会变成
  // 「not a function」）。
  const api = (connection.api ?? {}) as Record<string, unknown>
  const merge = (namespace: string, facades: Record<string, unknown>): void => {
    api[namespace] = { ...(api[namespace] as Record<string, unknown> | undefined), ...facades }
  }
  merge('settings', {
    describe: method('settings.describe'),
    openDocument: method('settings.openDocument'),
    update: method('settings.update'),
    replace: method('settings.replace'),
    mutate: method('settings.mutate'),
  })
  merge('credentials', {
    describe: method('credentials.describe'),
    set: method('credentials.set'),
    unset: method('credentials.unset'),
  })
  merge('llm', {
    providers: method('llm.providers'),
    discoverModels: method('llm.discoverModels'),
    health: method('llm.health'),
  })
  merge('models', {
    catalog: method('models.catalog'),
    initializeDefaultModel: method('models.initializeDefaultModel'),
  })
  // 官方包用的是复数命名空间 `agentPresets`，host 的方法名是单数 `agentPreset.*`。
  merge('agentPresets', {
    list: method('agentPreset.list'),
    select: method('agentPreset.select'),
    read: method('agentPreset.read'),
    copy: method('agentPreset.copy'),
    update: method('agentPreset.update'),
    remove: method('agentPreset.remove'),
    openDocument: method('agentPreset.openDocument'),
    // P1-1 / P1-3：官方 agentPresets 语义。
    resolve: method('agentPreset.resolve'),
    roots: method('agentPreset.roots'),
    authorable: method('agentPreset.authorable'),
    mount: method('agentPreset.mount'),
    composeFrom: method('agentPreset.composeFrom'),
    composedPreset: method('agentPreset.composedPreset'),
    recompose: method('agentPreset.recompose'),
    validate: method('agentPreset.validate'),
  })
  // 原本没有 api 的话补回去（少数 host 形态）。
  connection.api = api

  // Wexora 智能体域（plans / tasks / tools / toolPermissions / memory）——只加不改：
  // 契约表在 `@/features/agent/api-namespaces`，与后端 `server/src/methods.ts` 同源。
  // 官方包里没有这些域，门面由这里与 `@wexora/client-agent` 两处幂等合并。
  Object.assign(api, buildAgentFacades(method))
}
