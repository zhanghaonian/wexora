/**
 * 两个插件页面内容组件所需的注入面。
 *
 * `PluginsSection` / `MarketSection` 是 Wexora 自己的页面实现，这里把它们的
 * props 按框架分区组件的同一形态组装好。除文案外，现在还带入
 * `host`：真实安装 / 卸载 / 启停的入口（后端文件 + 浏览器模块图）。
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { PLUGINS_NS } from './locales'
import type { PluginsSectionInjected } from './PluginsSection'
import type { MarketSectionInjected } from './MarketSection'
import {
  pluginMarketHostFromApiBase,
  pluginMarketHostFromConnection,
  type PluginInstallRequest,
  type PluginMarketHost,
} from './market/host'
import { installedStore, type InstalledState } from './market/installed'
import { pluginRuntime } from './market/runtime'

/** 插件域对两个页面暴露的宿主面（RPC + 已安装清单 + 运行时）。 */
export interface PluginsHost {
  readonly installed: SnapshotStore<InstalledState>
  /**
   * 安装。`busyKey` 是卡片用来判定忙态的插件标识（通常传目录短名），
   * 不传则退回用请求里的 name / repo。
   */
  install(request: PluginInstallRequest, busyKey?: string): Promise<void>
  uninstall(id: string): Promise<void>
  setEnabled(id: string, enabled: boolean): Promise<void>
  refresh(): Promise<void>
}

const hostCache = new WeakMap<ClientContext, PluginsHost>()

function buildHost(ctx: ClientContext): PluginsHost {
  const cached = hostCache.get(ctx)
  if (cached !== undefined) return cached
  const connection = ctx.get('connection')
  const client: PluginMarketHost | null = pluginMarketHostFromConnection(connection)
  const host =
    client ??
    pluginMarketHostFromApiBase(
      typeof location === 'undefined' ? '/api' : `${location.origin}/api`,
    )
  installedStore.bind(host, pluginRuntime)
  const facade: PluginsHost = {
    installed: installedStore.store,
    install: async (request, busyKey) => {
      await installedStore.install(request, busyKey)
    },
    uninstall: (id) => installedStore.uninstall(id),
    setEnabled: (id, enabled) => installedStore.setEnabled(id, enabled),
    refresh: () => installedStore.refresh(),
  }
  hostCache.set(ctx, facade)
  return facade
}

export function pluginsInjected(ctx: ClientContext): PluginsSectionInjected {
  return {
    t: ctx.locale.bind(PLUGINS_NS),
    getLocale: () => ctx.locale.getSnapshot().active,
    host: buildHost(ctx),
  }
}

export function marketInjected(ctx: ClientContext): MarketSectionInjected {
  return {
    t: ctx.locale.bind(PLUGINS_NS),
    getLocale: () => ctx.locale.getSnapshot().active,
    host: buildHost(ctx),
  }
}
