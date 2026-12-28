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
  // 各 loader 只向 `__ModuleLoader__` 注册自身 factory，彼此无运行时依赖：
  // 并行拉取 54 个动态 chunk（串行时每个 chunk 都要等一个 RTT，冷启动尾延迟的主要来源）。
  const pending = UI_CLIENT_PLUGINS.filter((plugin) => !registered.has(plugin.id))
  const settled = await Promise.allSettled(pending.map((plugin) => plugin.load()))
  for (const [index, outcome] of settled.entries()) {
    const plugin = pending[index]
    if (outcome.status === 'fulfilled') {
      registered.add(plugin.id)
      loaded.push(plugin.id)
    } else {
      failed.push(toFailure(plugin.id, outcome.reason))
      console.error(`[wexora] 对话域 client bundle ${plugin.id} 注册失败:`, outcome.reason)
    }
  }

  // 3. 物化模块系统（门面 create 语义与宿主的 bootInjections 一致）。
  // 二次装配复用已物化的系统（见上）。
  const modules = installModuleSystem(facade, (url) => {
    throw new Error(`wexora: 模块图请求了未预载的 bundle ${url}`)
  })

  // 4. 并行物化所有模块，再按名册拓扑顺序 apply 到 cordis Context。
  //    `modules.import` 只调用已注册 factory 生成 exports，彼此独立；
  //    `ctx.plugin` 仍按依赖拓扑顺序执行，保持原有服务注入语义。
  const applicable = UI_CLIENT_PLUGINS.filter((plugin) => registered.has(plugin.id))
  const imported = await Promise.all(
    applicable.map(async (plugin) => {
      try {
        return { plugin, mod: await modules.import(plugin.id) }
      } catch (error) {
        failed.push(toFailure(plugin.id, error))
        console.error(`[wexora] 对话域插件 ${plugin.id} 导入失败:`, error)
        return undefined
      }
    }),
  )
  const ctx = new Context()
  for (const plugin of UI_CLIENT_PLUGINS) {
    if (!registered.has(plugin.id)) {
      failed.push({ id: plugin.id, message: 'client bundle 未注册，跳过应用' })
    }
  }
  for (const entry of imported) {
    if (entry === undefined) continue
    try {
      ctx.plugin(entry.mod as any, {})
    } catch (error) {
      failed.push(toFailure(entry.plugin.id, error))
      console.error(`[wexora] 对话域插件 ${entry.plugin.id} 应用失败:`, error)
    }
  }

  // 5. 等待 uiRenderer（ui-renderer 安装好 slot 渲染器后提供）。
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
      await ctx.fiber.dispose()
    },
  }
}

interface ServiceScope {
  [key: string]: any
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
