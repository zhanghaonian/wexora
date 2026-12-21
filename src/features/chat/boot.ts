/**
 * 对话域装配：把 client bundle 名册接到 `src/client/bootstrap.tsx` 的
 * `__ModuleLoader__` 门面上，物化模块系统，逐个 apply 插件，最后把
 * `uiRenderer` 挂到容器上。
 *
 * 这里不新起一套 boot：基础 7 个 client 入口（modules / connection / runtime /
 * locale / ui-theme / hmr / cordis-client-runner）仍由 `bootWexoraClient()` 装载，
 * 本文件只补齐它缺少的后半段——模块系统的 `create()` 与 entry 应用。
 */

import { Context } from '@deepseek-ai/cordis'
import type { ClientModuleSystem } from '@deepseek-ai/dsh-client-modules/client'
import { bootWexoraClient } from '@/client/bootstrap'
import { UI_CLIENT_PLUGINS } from './roster'
import { getFacade, installModuleSystem } from './module-system'
import {
  pluginMarketHostFromApiBase,
  pluginMarketHostFromConnection,
  type PluginMarketHost,
} from '@/features/plugins/market/host'
import { pluginRuntime } from '@/features/plugins/market/runtime'
import { ensureClientDependency } from '@/features/plugins/market/clientDependencies'

export interface PluginFailure {
  id: string
  message: string
}

export interface ChatDomainSession {
  /** 对话域 cordis 上下文；会话头 / 会话标签等需要它读服务。 */
  ctx: Context
  /** 已应用成功的 entry id。 */
  loaded: string[]
  /** 加载或应用失败的 entry。 */
  failed: PluginFailure[]
  /** 连接信息（来自 bootstrap 的推导）。 */
  connection: { base: string; apiBase: string; muxUrl: string; hostEventsUrl: string }
  /** 把 UI renderer 挂到容器；返回卸载函数。 */
  mount(container: HTMLElement): () => void
  /** 全量拆卸（页面级）。 */
  dispose(): Promise<void>
}

let sessionPromise: Promise<ChatDomainSession> | undefined

/** 幂等装配（React StrictMode 下安全）。 */
export function bootChatDomain(): Promise<ChatDomainSession> {
  if (sessionPromise === undefined) sessionPromise = doBoot()
  return sessionPromise
}

async function doBoot(): Promise<ChatDomainSession> {
  const loaded: string[] = []
  const failed: PluginFailure[] = []

  // 1. 现有装配层：安装 __ModuleLoader__ 门面 + 载入基础 client bundle。
  const base = await bootWexoraClient()
  loaded.push(...base.loaded)

  const facade = getFacade()

  // 2. 注册对话域 UI client bundle（跳过 bootstrap 已经装载的基础包）。
  const registered = new Set(base.registered)
  // 二次装配（Vite HMR 重放本模块、或同一页面内再次 boot）时，门面已切到
  // live 模式且模块系统已持有全部 factory。此时自研 entry 的 load() 会再次
  // 调用 __ModuleLoader__.load()，触发 `duplicate factory registration`，
  // 使这四个插件在新区里整体丢失（设置命名空间 / 页面 / 智能体门面 /
  // 插件文案）。工厂仍在旧系统里，直接复用即可。
  const liveFactories = (
    facade.__system as unknown as { factories?: Map<string, unknown> } | undefined
  )?.factories
  if (liveFactories !== undefined) {
    for (const plugin of UI_CLIENT_PLUGINS) {
      if (liveFactories.has(plugin.id)) registered.add(plugin.id)
    }
  }
  for (const plugin of UI_CLIENT_PLUGINS) {
    if (registered.has(plugin.id)) continue
    try {
      await plugin.load()
      registered.add(plugin.id)
      loaded.push(plugin.id)
    } catch (error) {
      failed.push(toFailure(plugin.id, error))
      console.error(`[wexora] 对话域 client bundle ${plugin.id} 注册失败:`, error)
    }
  }

  // 3. 物化模块系统（门面 create 语义与宿主的 bootInjections 一致）。
  // 二次装配复用已物化的系统（见上）。
  const modules = installModuleSystem(facade, (url) => {
    throw new Error(`wexora: 模块图请求了未预载的 bundle ${url}`)
  })

  // 4. 真实 cordis Context，逐个 apply 名册 entry。
  //    插件的 inject 由 cordis 自己等待，顺序只影响诊断信息。
  const ctx = new Context()
  for (const plugin of UI_CLIENT_PLUGINS) {
    if (!registered.has(plugin.id)) {
      failed.push({ id: plugin.id, message: 'client bundle 未注册，跳过应用' })
      continue
    }
    try {
      const mod = await modules.import(plugin.id)
      ctx.plugin(mod as any, {})
    } catch (error) {
      failed.push(toFailure(plugin.id, error))
      console.error(`[wexora] 对话域插件 ${plugin.id} 应用失败:`, error)
    }
  }

  // 5. 插件运行时：把「插件市场」里已安装且启用的浏览器插件真正物化进模块图。
  //    这些 bundle 不在预载名册里，由 pluginMarket.bundle 取文本后执行注册，
  //    再经 ClientModuleSystem 的 factory 分支物化并 apply 到同一个 ctx。
  const connection = ctx.get('connection')
  const pluginHost =
    pluginMarketHostFromConnection(connection) ??
    pluginMarketHostFromApiBase(base.connection.apiBase)
  pluginRuntime.attach(ctx, modules, pluginHost, ensureClientDependency)
  void applyInstalledWhenReady(pluginHost).then((ids) => {
    loaded.push(...ids)
  })

  // 6. 等待 uiRenderer（ui-renderer 安装好 slot 渲染器后提供）。
  const renderer = await waitForService<{ mount(container: HTMLElement): () => void }>(
    ctx,
    'uiRenderer',
    30_000,
  )

  const mount = (container: HTMLElement): (() => void) => {
    const dispose = renderer.mount(container)
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  }

  return {
    ctx,
    loaded,
    failed,
    connection: base.connection,
    mount,
    dispose: async () => {
      pluginRuntime.reset()
      await ctx.fiber.dispose()
    },
  }
}

interface ServiceScope {
  [key: string]: any
}

/**
 * 装载已安装插件的浏览器端，后端未就绪时重试。
 *
 * 壳先起窗口再解析后端，boot 早期 `pluginMarket.list` 会拿到静态服务的 503；
 * 只试一次就等于「重启后插件一律不装载，直到手动刷新」。这里先试一次，
 * 失败就等 `wexora:backend-ready`（并挂轮询兜底，信号错过也能恢复）。
 */
async function applyInstalledWhenReady(host: PluginMarketHost): Promise<string[]> {
  const attempt = async (): Promise<boolean> => {
    try {
      const entries = await host.list()
      await pluginRuntime.applyInstalled(entries)
      return true
    } catch (error) {
      console.warn(
        '[wexora] 插件市场清单暂不可用（后端可能仍在启动）：',
        error instanceof Error ? error.message : String(error),
      )
      return false
    }
  }

  if (await attempt()) return pluginRuntime.loadedIds()

  const off = window.wexora?.onBackendReady(() => resolveReady())
  let resolveReady!: () => void
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  // 兜底：信号错过 / 无桥（浏览器 dev）时 2s 后也要再试。
  const timer = setTimeout(resolveReady, 2_000)
  await ready
  clearTimeout(timer)
  off?.()

  // 后端就绪后仍可能有一个 RPC 冷启动窗口，轮询几次。
  for (let i = 0; i < 15; i += 1) {
    if (await attempt()) break
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  return pluginRuntime.loadedIds()
}

/** 等待某个服务就绪；超时抛错，避免 UI 无限停在装配态。 */
async function waitForService<T>(
  ctx: Context,
  service: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      new Promise<T>((resolve, reject) => {
        const fiber = ctx.inject([service], (scope: ServiceScope) => {
          resolve(scope[service] as T)
        })
        // 插件体只在服务就绪时运行；若 apply 本身失败，fiber 会 reject。
        void fiber.then(
          () => {},
          (error: unknown) => reject(error),
        )
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`wexora: 等待服务 ${service} 超时`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function toFailure(id: string, error: unknown): PluginFailure {
  return { id, message: error instanceof Error ? error.message : String(error) }
}
