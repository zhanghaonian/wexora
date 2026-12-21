/**
 * 已安装插件 store：服务端清单 + 浏览器端运行时的统一入口。
 *
 * 页面（插件 / 插件市场）不直接摸 RPC，而是订阅这里的 SnapshotStore；
 * 任何安装 / 卸载 / 启停都会同时驱动后端的真实文件与浏览器模块图。
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore, messageOf } from '../snapshot'
import type {
  InstalledPluginEntry,
  PluginInstallRequest,
  PluginMarketHost,
} from './host'
import { pluginRuntime } from './runtime'

/** 正在进行的操作类型：安装 / 卸载 / 启停。 */
export type InstalledBusyAction = 'install' | 'uninstall' | 'toggle'

export interface InstalledState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  entries: readonly InstalledPluginEntry[]
  error: string | null
  /**
   * 正在进行的目标操作，**按插件标识逐个记录**，不再是一个全局布尔。
   * 键的约定：
   *   - 安装中：市场目录短名（调用方传 `busyKey`，与卡片 `plugin.name` 对应）；
   *   - 卸载 / 启停中：`entry.id`。
   * 值是操作类型，UI 据此决定按钮文案（安装中 / 处理中）。
   */
  busy: Readonly<Record<string, InstalledBusyAction>>
}

export const emptyInstalledState: InstalledState = {
  status: 'idle',
  entries: [],
  error: null,
  busy: {},
}

/** 取某个插件标识当前正在进行的操作；没有则返回 null。 */
export function installedBusyAction(
  state: InstalledState,
  key: string | null | undefined,
): InstalledBusyAction | null {
  if (key === null || key === undefined) return null
  return state.busy[key] ?? null
}

export const noopInstalledSubscribe = (): (() => void) => () => undefined

export class InstalledStore {
  readonly store: SnapshotStore<InstalledState> = createSnapshotStore<InstalledState>({
    status: 'idle',
    entries: [],
    error: null,
    busy: {},
  })

  private host: PluginMarketHost | null = null
  private queue: Promise<unknown> = Promise.resolve()
  /** 进行中的操作 promise：同一标识的重复点击直接复用，避免重复触发安装 / 卸载。 */
  private inflight = new Map<string, Promise<unknown>>()

  /** 由 `injected.ts` 在插件域 apply 时调用。 */
  bind(host: PluginMarketHost, runtime: typeof pluginRuntime): void {
    this.host = host
    runtime.setHost(host)
    void this.refresh(runtime)
  }

  get entries(): readonly InstalledPluginEntry[] {
    return this.store.getSnapshot().entries
  }

  isInstalled(nameOrId: string): boolean {
    return this.store.getSnapshot().entries.some(
      (row) => row.name === nameOrId || row.id === nameOrId,
    )
  }

  async refresh(runtime: typeof pluginRuntime = pluginRuntime): Promise<void> {
    if (this.host === null) return
    this.store.update((draft) => {
      draft.status = 'loading'
    })
    try {
      const entries = await this.host.list()
      // 保留进行中的忙态：刷新可能由外部触发，不应把别的卡片的进度清掉。
      this.store.set({
        status: 'ready',
        entries,
        error: null,
        busy: this.store.getSnapshot().busy,
      })
    } catch (error) {
      this.store.update((draft) => {
        draft.status = 'error'
        draft.error = messageOf(error)
      })
    }
  }

  /** 同步标记忙态：调用方在 enqueue 之前调用，按钮立刻禁用，不给双击留窗口。 */
  private beginBusy(key: string, action: InstalledBusyAction): void {
    this.store.update((draft) => {
      draft.busy = { ...draft.busy, [key]: action }
      draft.error = null
    })
  }

  private endBusy(key: string): void {
    this.store.update((draft) => {
      if (draft.busy[key] === undefined) return
      const busy = { ...draft.busy }
      delete busy[key]
      draft.busy = busy
    })
  }

  /** 同一标识已有进行中的操作时复用其 promise（重复点击不再打第二次后端）。 */
  private dedupe<T>(key: string, task: () => Promise<T>): Promise<T> {
    const running = this.inflight.get(key)
    if (running !== undefined) return running as Promise<T>
    const run = task()
    this.inflight.set(key, run)
    const clear = (): void => {
      if (this.inflight.get(key) === run) this.inflight.delete(key)
    }
    run.then(clear, clear)
    return run
  }

  async install(
    request: PluginInstallRequest,
    busyKey?: string,
  ): Promise<InstalledPluginEntry> {
    const host = this.host
    if (host === null) throw new Error('插件市场未连接后端')
    // 安装请求本身可能只有 repo / url，目录卡片需要传 `busyKey` 才能按条目判定忙态。
    const key = busyKey ?? request.name ?? request.repo ?? '__install'
    return this.dedupe(key, async () => {
      this.beginBusy(key, 'install')
      try {
        return await this.enqueue(async () => {
          const entry = await host.install(request)
          // 后端已落地；浏览器端立即装载（失败不阻断安装结果）。
          try {
            await pluginRuntime.load(entry)
          } catch (error) {
            console.error(`[wexora] 插件 ${entry.id} 浏览器端装载失败:`, error)
          }
          await this.refresh()
          return entry
        })
      } finally {
        this.endBusy(key)
      }
    })
  }

  async uninstall(id: string): Promise<void> {
    const host = this.host
    if (host === null) throw new Error('插件市场未连接后端')
    return this.dedupe(id, async () => {
      this.beginBusy(id, 'uninstall')
      try {
        await this.enqueue(async () => {
          try {
            await pluginRuntime.unload(id)
          } catch (error) {
            console.error(`[wexora] 插件 ${id} 浏览器端拆卸失败:`, error)
          }
          await host.uninstall(id)
          await this.refresh()
        })
      } finally {
        this.endBusy(id)
      }
    })
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const host = this.host
    if (host === null) throw new Error('插件市场未连接后端')
    return this.dedupe(id, async () => {
      this.beginBusy(id, 'toggle')
      try {
        await this.enqueue(async () => {
          try {
            const entry = await host.setEnabled(id, enabled)
            if (enabled) {
              try {
                await pluginRuntime.load(entry)
              } catch (error) {
                console.error(`[wexora] 插件 ${entry.id} 浏览器端装载失败:`, error)
              }
            } else {
              await pluginRuntime.unload(id)
            }
          } finally {
            await this.refresh()
          }
        })
      } finally {
        this.endBusy(id)
      }
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }
}

/** 全局唯一 store：插件域两个页面与对话域装配层共享。 */
export const installedStore = new InstalledStore()
