/**
 * 模块系统装配：把 `src/client/bootstrap.tsx` 安装的 queue 门面补齐成宿主的引导门面，并物化 `@deepseek-ai/dsh-client-modules` 的 `ClientModuleSystem`。
 *
 * 语义与 `dsh-client-modules` 的 `bootInjections()` 内联 queue 脚本一致：
 *   - 门面先处于 `queue` 模式，`load()` 只入队；
 *   - `create()` 取出 modules bundle 的注册，用「禁止 require」的引导 require
 *     物化它，再调用其 `createClientModuleSystem`；
 *   - 构造函数把队列排空、切换到 `live` 模式，之后 `load()` 直接注册。
 */

import type {
  ClientModuleCreateOptions,
  ClientModuleLoaderTarget,
  ClientModuleSystem,
  WebBootGraph,
} from '@deepseek-ai/dsh-client-modules/client'
import { CLIENT_GRAPH_REV, UI_CLIENT_PLUGINS } from './roster'
import { getStaticModules } from './static-modules'

const MODULES_ID = '@deepseek-ai/dsh-client-modules'

interface BundleRegistration {
  id: string
  factory: (require: (specifier: string) => unknown) => Record<string, unknown>
}

/** `src/client/bootstrap.tsx` 的 queue 门面 + 本文件补齐的 `mode` / `pendingQueue`。 */
export interface ChatModuleLoaderFacade {
  load(registration: BundleRegistration): void
  create(options?: Record<string, unknown>): unknown
  __registrations?: BundleRegistration[]
  mode?: 'queue' | 'live'
  pendingQueue?: BundleRegistration[]
  /** 已物化的模块系统（本文件缓存，便于重复调用）。 */
  __system?: ClientModuleSystem
}

/** 组成 `window.__DSH_BOOT__` 图（模块图顺序 = 名册顺序）。 */
export function composeBootGraph(): WebBootGraph {
  return {
    rev: CLIENT_GRAPH_REV,
    entries: UI_CLIENT_PLUGINS.map((plugin) => ({
      id: plugin.id,
      url: `/plugins/${plugin.id}/client.js?rev=${CLIENT_GRAPH_REV}`,
      rev: CLIENT_GRAPH_REV,
      ...(plugin.immediately ? { immediately: true } : {}),
    })),
  }
}

/** 取当前页面上的门面（由 `bootWexoraClient()` 安装）。 */
export function getFacade(): ChatModuleLoaderFacade {
  const facade = window.__ModuleLoader__ as ChatModuleLoaderFacade | undefined
  if (facade === undefined) {
    throw new Error('wexora: window.__ModuleLoader__ 门面缺失（先调用 bootWexoraClient()）')
  }
  return facade
}

/**
 * 安装模块系统。可重复调用：首次真正 `create()`，之后直接返回已建实例。
 * @param loadBundle 模块图请求未预载 bundle 时的传输钩子（本装配预载全名册，正常不会触发）。
 */
export function installModuleSystem(
  facade: ChatModuleLoaderFacade,
  loadBundle: (url: string) => Promise<void>,
): ClientModuleSystem {
  const target = facade as ClientModuleLoaderTarget & ChatModuleLoaderFacade
  if (target.mode === 'live' && facade.__system !== undefined) {
    return facade.__system
  }
  if (target.mode === undefined) target.mode = 'queue'
  if (target.pendingQueue === undefined) target.pendingQueue = facade.__registrations ?? []

  facade.create = ((options: Record<string, unknown> = {}) => {
    if (target.mode !== 'queue') {
      throw new Error('wexora: __ModuleLoader__.create 只能在模块系统引导前调用一次')
    }
    const queue = target.pendingQueue ?? []
    const index = queue.findIndex((registration) => registration.id === MODULES_ID)
    const registration = index >= 0 ? queue[index] : undefined
    if (registration === undefined) {
      throw new Error(`wexora: 门面队列缺少 ${MODULES_ID}/client 的注册`)
    }
    queue.splice(index, 1)

    const exports = registration.factory((specifier) => {
      throw new Error(`wexora: ${MODULES_ID} 引导期间禁止 require("${specifier}")`)
    })
    if (
      typeof exports !== 'object' ||
      exports === null ||
      typeof (exports as Record<string, unknown>).createClientModuleSystem !== 'function' ||
      typeof (exports as Record<string, unknown>).apply !== 'function'
    ) {
      throw new Error('wexora: modules bundle 未导出引导面（createClientModuleSystem / apply）')
    }

    const createOptions: ClientModuleCreateOptions = {
      boot: composeBootGraph(),
      staticModules: getStaticModules(),
      loadBundle,
      ...options,
    }
    const system = (exports as unknown as {
      createClientModuleSystem: (
        target: ClientModuleLoaderTarget,
        bootstrap: { id: string; exports: Record<string, unknown> },
        options: ClientModuleCreateOptions,
      ) => ClientModuleSystem
    }).createClientModuleSystem(
      target,
      { id: registration.id, exports },
      createOptions,
    )
    ;(facade as ChatModuleLoaderFacade & { __system?: ClientModuleSystem }).__system = system
    return system
  }) as ChatModuleLoaderFacade['create']

  return facade.create({}) as ClientModuleSystem
}
