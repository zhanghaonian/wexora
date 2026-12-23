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
  type PluginAuditResult,
  type PluginInstallRequest,
  type PluginMarketHost,
} from './market/host'
import { installedStore, type InstalledState } from './market/installed'
import { pluginRuntime } from './market/runtime'
import { HostInventoryStore, type HostInventoryState } from './hostInventory'

/** 插件域对两个页面暴露的宿主面（RPC + 已安装清单 + 运行时）。 */
export interface PluginsHost {
  readonly installed: SnapshotStore<InstalledState>
  /**
   * 安装。`busyKey` 是卡片用来判定忙态的插件标识（通常传目录短名），
   * 不传则退回用请求里的 name / repo / url。
   */
  install(request: PluginInstallRequest, busyKey?: string): Promise<void>
  /** 取消某个正在进行的安装（键与 `install` 的 busyKey 一致）。 */
  cancelInstall(key: string): Promise<void>
  uninstall(id: string): Promise<void>
  setEnabled(id: string, enabled: boolean): Promise<void>
  /** 更新到指定版本（不传则最新）。 */
  update(id: string, version?: string): Promise<void>
  /** 回滚到更新前的备份目录。 */
  rollback(id: string): Promise<void>
  /** 只读：复算目录指纹。 */
  verify(id: string): Promise<{ ok: boolean; expected: string | null; actual: string; reason?: string }>
  /** 只读：权限 / 静态扫描 / 签名审计。 */
  audit(id: string): Promise<PluginAuditResult>
  /** 行表 patch 忽略项。 */
  patchWarnings(): Promise<string[]>
  refresh(): Promise<void>
  /** 宿主插件清单（无宿主时为 unsupported，UI 如实显示）。 */
  readonly inventory: SnapshotStore<HostInventoryState>
  refreshInventory(): Promise<void>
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
  // 宿主清单只在宿主装配了 host-plugin-inventory 时可用；Wexora 没有 host，
  // 这里照实例化一次，让 UI 能如实显示「未连接宿主」而不是空列表。
  const inventory = new HostInventoryStore(connection)
  void inventory.load()
  const facade: PluginsHost = {
    installed: installedStore.store,
    install: async (request, busyKey) => {
      await installedStore.install(request, busyKey)
    },
    cancelInstall: (key) => installedStore.cancelInstall(key),
    uninstall: (id) => installedStore.uninstall(id),
    setEnabled: (id, enabled) => installedStore.setEnabled(id, enabled),
    update: async (id, version) => {
      await installedStore.update(id, version)
    },
    rollback: async (id) => {
      await installedStore.rollback(id)
    },
    verify: (id) => installedStore.verify(id),
    audit: (id) => installedStore.audit(id),
    patchWarnings: () => installedStore.patchWarnings(),
    refresh: () => installedStore.refresh(),
    inventory: inventory.store,
    refreshInventory: () => inventory.load(),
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
