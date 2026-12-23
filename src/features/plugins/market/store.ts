/**
 * 插件 / 插件市场的本地账本。
 *
 * 真实安装路径是 `dsh plugin --profile <profile> add <source>`，由 host /
 * CLI 落到 profile 的 node_modules 与 cordis patch。Wexora 的渲染进程既不能跑
 * CLI 也不能写 profile，因此这里把「安装 / 收藏 / 市场源」实现为一份本地账本，
 * 并把 CLI 安装命令原样带在条目上，供用户在终端执行。账本持久化在
 * localStorage，键名带版本号。
 *
 * 事实源仍是 host：若连上宿主，真实 Loader 清单以 `remote.pluginInventory`
 * 为准。本账本不冒充 host 状态。
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { MarketPlugin } from './catalog'
import { createSnapshotStore } from '../snapshot'

const STATE_KEY = 'wexora.market.state.v2'
const LEGACY_INSTALLED_KEY = 'wexora.market.installed.v1'
const LEGACY_DISABLED_KEY = 'wexora.market.disabled.v1'

/** 市场渠道：官方 awesome-dsh-plugin，或开放的社区源（自定义地址）。 */
export type MarketChannel = 'dsh-market' | 'dsh-community-market'

/** 一个已安装条目（目录条目的最小投影 + 安装时间）。 */
export interface InstalledPlugin {
  name: string
  owner: string
  /** CLI 安装命令（来自目录）。 */
  install: string
  installedAt: string
}

export interface MarketState {
  installed: InstalledPlugin[]
  /** 被用户停用的市场插件名。 */
  disabled: string[]
  /** 被用户显式启用的内置插件 id（默认值由内置清单自己给出）。 */
  enabled: string[]
  /** 用户关闭的内置插件 id。 */
  builtinDisabled: string[]
  /** 市场收藏的插件名。 */
  favorites: string[]
  /** 当前市场渠道。 */
  channel: MarketChannel
  /** 社区源的自定义地址。 */
  customUrl: string
  /** 是否隐藏「最近收录」横滑。 */
  hiddenRecent: boolean
  /** AI 搜索开关（展示用偏好）。 */
  aiSearch: boolean
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    if (raw === null || raw.length === 0) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value))
  } catch {
    /* 隐私模式 / 无 storage：账本退化为内存态 */
  }
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((row): row is string => typeof row === 'string') : []
}

function normalizeInstalled(value: unknown): InstalledPlugin[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((row) => {
    if (typeof row !== 'object' || row === null) return []
    const record = row as Record<string, unknown>
    if (typeof record.name !== 'string' || record.name.length === 0) return []
    return [
      {
        name: record.name,
        owner: typeof record.owner === 'string' ? record.owner : '',
        install: typeof record.install === 'string' ? record.install : '',
        installedAt: typeof record.installedAt === 'string' ? record.installedAt : '',
      },
    ]
  })
}

function normalizeState(value: unknown): MarketState {
  const persisted = (value !== null && typeof value === 'object' ? value : {}) as Partial<MarketState>
  const legacyInstalled = normalizeInstalled(
    readJson<unknown>(LEGACY_INSTALLED_KEY, []),
  )
  const legacyDisabled = asStringArray(readJson<unknown>(LEGACY_DISABLED_KEY, []))
  return {
    installed: normalizeInstalled(persisted.installed ?? legacyInstalled),
    disabled: asStringArray(persisted.disabled ?? legacyDisabled),
    enabled: asStringArray(persisted.enabled),
    builtinDisabled: asStringArray(persisted.builtinDisabled),
    favorites: asStringArray(persisted.favorites),
    channel: persisted.channel === 'dsh-community-market' ? 'dsh-community-market' : 'dsh-market',
    customUrl: typeof persisted.customUrl === 'string' ? persisted.customUrl : '',
    hiddenRecent: persisted.hiddenRecent === true,
    aiSearch: persisted.aiSearch === true,
  }
}

/** 壳的静态服务端口每次启动都变，localStorage 按 origin 隔离会丢账本；优先读主进程 userData。 */
function readState(): MarketState {
  return normalizeState(readJson<Partial<MarketState> | null>(STATE_KEY, null))
}

export class MarketStore {
  readonly store: SnapshotStore<MarketState> = createSnapshotStore<MarketState>(readState())

  constructor() {
    // 有壳时从 userData 覆盖本地快照（异步，拿到后直接写 store，订阅者自动更新）。
    if (typeof window === 'undefined' || window.wexora?.getMarketState === undefined) return
    void window.wexora.getMarketState().then((saved) => {
      if (saved === null || saved === undefined) {
        // 首次迁移：把 localStorage 里的老账本推到主进程，之后以主进程为准。
        window.wexora?.setMarketState(this.store.getSnapshot())
        return
      }
      const migrated = normalizeState(saved)
      this.store.update((draft) => { Object.assign(draft, migrated) })
    }).catch(() => { /* 无壳 / IPC 失败：保留 localStorage 快照 */ })
  }

  private persist(): void {
    const snapshot = this.store.getSnapshot()
    writeJson(STATE_KEY, snapshot)
    if (typeof window !== 'undefined') window.wexora?.setMarketState(snapshot)
  }

  private commit(mutator: (draft: MarketState) => void): void {
    this.store.update(mutator)
    this.persist()
  }

  isInstalled(name: string): boolean {
    return this.store.getSnapshot().installed.some((row) => row.name === name)
  }

  isDisabled(name: string): boolean {
    return this.store.getSnapshot().disabled.includes(name)
  }

  isFavorite(name: string): boolean {
    return this.store.getSnapshot().favorites.includes(name)
  }

  install(plugin: MarketPlugin): void {
    const state = this.store.getSnapshot()
    if (state.installed.some((row) => row.name === plugin.name)) return
    const entry: InstalledPlugin = {
      name: plugin.name,
      owner: plugin.owner,
      install: plugin.install,
      installedAt: new Date().toISOString(),
    }
    this.commit((draft) => {
      draft.installed = [...state.installed, entry]
      // 重新安装视为启用。
      draft.disabled = state.disabled.filter((name) => name !== plugin.name)
    })
  }

  uninstall(name: string): void {
    const state = this.store.getSnapshot()
    this.commit((draft) => {
      draft.installed = state.installed.filter((row) => row.name !== name)
      draft.disabled = state.disabled.filter((row) => row !== name)
      draft.favorites = state.favorites.filter((row) => row !== name)
    })
  }

  setEnabled(name: string, enabled: boolean): void {
    const state = this.store.getSnapshot()
    const disabled = enabled
      ? state.disabled.filter((row) => row !== name)
      : state.disabled.includes(name)
        ? state.disabled
        : [...state.disabled, name]
    this.commit((draft) => {
      draft.disabled = disabled
    })
  }

  toggleFavorite(name: string): void {
    const state = this.store.getSnapshot()
    const favorites = state.favorites.includes(name)
      ? state.favorites.filter((row) => row !== name)
      : [...state.favorites, name]
    this.commit((draft) => {
      draft.favorites = favorites
    })
  }

  /** 内置插件的启用态：显式开启 > 显式关闭 > 清单默认值。 */
  builtinEnabled(id: string, enabledByDefault: boolean): boolean {
    const state = this.store.getSnapshot()
    if (state.enabled.includes(id)) return true
    if (state.builtinDisabled.includes(id)) return false
    return enabledByDefault
  }

  setBuiltinEnabled(id: string, enabled: boolean): void {
    const state = this.store.getSnapshot()
    const enabledIds = enabled
      ? state.enabled.includes(id) ? state.enabled : [...state.enabled, id]
      : state.enabled.filter((row) => row !== id)
    const disabledIds = enabled
      ? state.builtinDisabled.filter((row) => row !== id)
      : state.builtinDisabled.includes(id)
        ? state.builtinDisabled
        : [...state.builtinDisabled, id]
    this.commit((draft) => {
      draft.enabled = enabledIds
      draft.builtinDisabled = disabledIds
    })
  }

  setChannel(channel: MarketChannel): void {
    this.commit((draft) => {
      draft.channel = channel
    })
  }

  setCustomUrl(url: string): void {
    this.commit((draft) => {
      draft.customUrl = url
    })
  }

  setHiddenRecent(hidden: boolean): void {
    this.commit((draft) => {
      draft.hiddenRecent = hidden
    })
  }

  setAiSearch(on: boolean): void {
    this.commit((draft) => {
      draft.aiSearch = on
    })
  }

  /**
   * 目录刷新信号：写入方（「插件」页的刷新按钮） bump 一下，
   * 市场页订阅后重新拉一次目录。不走账本、不持久化。
   * 用箭头属性：调用方常常把方法单独传给 useSyncExternalStore，不能丢 this。
   */
  private catalogVersion = 0
  private readonly catalogListeners = new Set<() => void>()

  refreshCatalog = (): void => {
    this.catalogVersion += 1
    for (const listener of [...this.catalogListeners]) listener()
  }

  subscribeCatalog = (listener: () => void): (() => void) => {
    this.catalogListeners.add(listener)
    return () => {
      this.catalogListeners.delete(listener)
    }
  }

  getCatalogVersion = (): number => this.catalogVersion
}

/** 全局唯一账本：插件区与市场区共享同一份启停状态。 */
export const marketStore = new MarketStore()
