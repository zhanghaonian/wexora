/**
 * Wexora 智能体域 client 插件（`@wexora/client-agent`）。
 *
 * 职责：把 plans / tasks / tools / toolPermissions / memory 五个新域接到客户端
 * 装配里。官方包只认 `connection.api.<命名空间>.<方法>(对象负载)` 这一种形态
 * （见 `dsh-client-connection` 的 `AbstractApiClient`），而 `WebApiClient` 只有
 * `callUnary`，通用出口是 `connection.rpc.call(channel, endpoint, payload)`。
 *
 * 所以这里做两件事：
 *   1. 按 `api-namespaces.ts` 的契约表，把 `connection.rpc.call('/api', …)` 包成
 *      官方签名，合并进 `connection.api`（与 `@wexora/client-connection-api` 同一手法，
 *      两处装出来的门面同形且幂等）；
 *   2. 在 cordis 上提供 `agentApi` 服务，给 Wexora 自己的界面一个类型化入口
 *      （`ctx.agentApi.call('memory', 'search', {…})`），不必再去摸 `connection.api`。
 *
 * 服务依赖：`connection`（RPC 出口）、`locale`（文案）。
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import {
  AGENT_API_NAMESPACES,
  AGENT_NAMESPACE_PREFIX,
  buildAgentFacades,
  type AgentNamespace,
  type AgentUnaryMethod,
} from './api-namespaces'
import { AGENT_NS, en, zh } from './locales'
import { NetworkPolicySection } from './tabs/NetworkPolicySection'
import { ContextSettingsSection } from './tabs/ContextSettingsSection'
import {
  agentCallFromConnectionOrOrigin,
  buildAgentHost,
  type AgentHost,
} from './host'
import type { AgentSectionInjected } from './AgentSection'
import type { ProjectionFace } from './tabs/shared'

export const inject = ['slots', 'connection', 'locale'] as const

interface RpcCall {
  (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown>
}

interface ConnectionLike {
  rpc?: { call: RpcCall }
  api?: Record<string, unknown>
}

/** 域服务：命名空间契约表 + 免门面的通用调用。 */
export interface AgentApiService {
  namespaces: typeof AGENT_API_NAMESPACES
  /** 直接按「命名空间 + 方法」调用；方法名不在契约表里也能用。 */
  call(
    namespace: AgentNamespace,
    method: string,
    payload?: unknown,
    signal?: AbortSignal,
  ): Promise<{ result: any }>
}

export function apply(ctx: ClientContext): void {
  // 1. 文案（与 @wexora/client-ui-plugins 同一手法）。
  ctx.effect(() => ctx.locale.register(AGENT_NS, 'zh', zh), 'wexora-agent: zh dictionaries')
  ctx.effect(() => ctx.locale.register(AGENT_NS, 'en', en), 'wexora-agent: en dictionaries')

  const connection = ctx.get('connection') as unknown as ConnectionLike | undefined
  const rpc = connection?.rpc
  if (connection === undefined || typeof rpc?.call !== 'function') {
    console.warn('[wexora] agent: connection.rpc 不可用，跳过命名空间门面装配')
    return
  }
  const call = rpc.call.bind(rpc)
  const method = (endpoint: string): AgentUnaryMethod => {
    return async (payload: unknown, signal?: AbortSignal): Promise<{ result: any }> => {
      const result = (await call('/api', endpoint, payload, signal)) as { result?: unknown }
      return { result }
    }
  }

  // 2. 合并进 connection.api（必须「合并」而不是替换：dsh-client-runtime 直接用
  //    connection.api.workspace.list / sessions.list / subagents.* 等命名空间）。
  const api = (connection.api ?? {}) as Record<string, unknown>
  Object.assign(api, buildAgentFacades(method))
  connection.api = api

  // 3. 域服务：给 Wexora 自己的 UI 用。
  const service: AgentApiService = {
    namespaces: AGENT_API_NAMESPACES,
    call: (namespace, name, payload, signal) =>
      method(`${AGENT_NAMESPACE_PREFIX[namespace]}.${name}`)(payload, signal),
  }
  ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('agentApi', service)

  // 4. 设置面板「网络出站」分区（P0-8 / P3-47）。之前被 WIP 移除且未迁移，
  //    后端 networkPolicy.get/set 有 RPC 但 UI 不可达。
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'security',
            order: 40,
            label: () => ctx.locale.bind(AGENT_NS)('networkTitle'),
            inject: () => ({ host: buildHost(ctx), t: ctx.locale.bind(AGENT_NS) }),
          },
          NetworkPolicySection,
        ),
      ),
    'wexora-agent: network policy settings section',
  )
  // 5. 设置面板「上下文」分区（P1-3 / P1-4 / P3-47）：推理链回灌 + 推理预算。
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'context',
            order: 41,
            label: () => ctx.locale.bind(AGENT_NS)('contextReasoningTitle'),
            inject: () => ({ host: buildHost(ctx), t: ctx.locale.bind(AGENT_NS) }),
          },
          ContextSettingsSection,
        ),
      ),
    'wexora-agent: context settings section',
  )
}

// ------------------------------------------------------------------ 页面注入

interface SessionsRuntimeLike {
  list: {
    getSnapshot(): { current?: string }
    subscribe(listener: () => void): () => void
  }
  /** 会话绑定：`binding(id).session.projections.faceOf(key)` 是投影订阅面。 */
  binding(id: string): {
    session: { projections: { faceOf(key: string): ProjectionFace } }
  } | undefined
}

interface WorkspacesRuntimeLike {
  list: {
    getSnapshot(): {
      items: Array<{ workspaceId: string; sessionIds: string[] }>
      recentWorkspaceId?: string
    }
  }
}

const hostCache = new WeakMap<ClientContext, AgentHost>()

function buildHost(ctx: ClientContext): AgentHost {
  const cached = hostCache.get(ctx)
  if (cached !== undefined) return cached
  const host = buildAgentHost(agentCallFromConnectionOrOrigin(ctx.get('connection')))
  hostCache.set(ctx, host)
  return host
}

/** 当前工作区 = 当前会话所属工作区，否则最近活跃，再否则列表首项。 */
function currentWorkspaceId(ctx: ClientContext): string | undefined {
  const workspaces = ctx.get('workspaces') as unknown as WorkspacesRuntimeLike | undefined
  if (workspaces === undefined) return undefined
  const state = workspaces.list.getSnapshot()
  const sessions = ctx.get('sessions') as unknown as SessionsRuntimeLike | undefined
  const current = sessions?.list.getSnapshot().current
  if (current !== undefined) {
    const owned = state.items.find((item) => item.sessionIds.includes(current))
    if (owned !== undefined) return owned.workspaceId
  }
  if (state.recentWorkspaceId !== undefined) return state.recentWorkspaceId
  return state.items[0]?.workspaceId
}

/** 页面（`@/features/pages`）用的注入面：文案 + 宿主 + 当前会话/工作区。 */
export function agentInjected(ctx: ClientContext): AgentSectionInjected {
  const sessions = ctx.get('sessions') as unknown as SessionsRuntimeLike | undefined
  return {
    t: ctx.locale.bind(AGENT_NS),
    getLocale: () => ctx.locale.getSnapshot().active,
    host: buildHost(ctx),
    currentSessionId: () => sessions?.list.getSnapshot().current,
    subscribeSessions: (listener) => sessions?.list.subscribe(listener) ?? (() => {}),
    currentWorkspaceId: () => currentWorkspaceId(ctx),
    projectionFace: (sessionId, key) => {
      if (sessionId === undefined) return undefined
      return sessions?.binding(sessionId)?.session.projections.faceOf(key)
    },
  }
}