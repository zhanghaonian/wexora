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
  PluginAuditResult,
  PluginInstallRequest,
  PluginInstallStage,
  PluginMarketHost,
} from './host'
import { pluginRuntime } from './runtime'

/** 正在进行的操作类型：安装 / 卸载 / 启停 / 更新 / 回滚 / 校验 / 审计。 */
export type InstalledBusyAction =
  | 'install'
  | 'uninstall'
  | 'toggle'
  | 'update'
  | 'rollback'
  | 'verify'
  | 'audit'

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
  /**
   * 安装阶段（按插件标识逐个记录）。键与 `busy` 的安装键一致；
   * 没有进行中的安装时该键不存在。UI 用它显示「下载 / 解压 / 校验…」。
   */
  stages: Readonly<Record<string, PluginInstallStage>>
}

export const emptyInstalledState: InstalledState = {
  status: 'idle',
  entries: [],
  error: null,
  busy: {},
  stages: {},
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
    stages: {},
  })

  private host: PluginMarketHost | null = null
  private queue: Promise<unknown> = Promise.resolve()
  /** 进行中的操作 promise：同一标识的重复点击直接复用，避免重复触发安装 / 卸载。 */
  private inflight = new Map<string, Promise<unknown>>()
  /** 安装键 → 后端 requestId（取消 / 进度轮询用）。 */
  private installRequests = new Map<string, string>()
  /** 安装键 → 进度轮询定时器。 */
  private stageTimers = new Map<string, number>()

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
    const hadEntries = this.store.getSnapshot().entries.length > 0
    this.store.update((draft) => {
      // 已有清单时保持 ready：后台刷新不该让整页闪回「加载中」。
      if (!hadEntries) draft.status = 'loading'
    })
    try {
      const entries = await this.host.list()
      // 保留进行中的忙态：刷新可能由外部触发，不应把别的卡片的进度清掉。
      this.store.set({
        status: 'ready',
        entries,
        error: null,
        busy: this.store.getSnapshot().busy,
        stages: this.store.getSnapshot().stages,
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
    // URL 安装没有 name / repo，必须把 url 也算进键，否则两个不同 URL 会互相复用 promise。
    const key = busyKey ?? request.name ?? request.repo ?? request.url ?? '__install'
    return this.dedupe(key, async () => {
      const requestId = `install-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      this.installRequests.set(key, requestId)
      this.startStagePolling(key, requestId)
      this.beginBusy(key, 'install')
      try {
        return await this.enqueue(async () => {
          const entry = await host.install({ ...request, requestId })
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
        this.stopStagePolling(key)
        this.installRequests.delete(key)
        this.endBusy(key)
      }
    })
  }

  /** 取消某个正在进行的安装（按卡片键；没有 requestId 时交给后端取消最早的一个）。 */
  async cancelInstall(key: string): Promise<void> {
    const host = this.host
    if (host === null) return
    const requestId = this.installRequests.get(key)
    try {
      await host.cancel(requestId)
    } finally {
      this.stopStagePolling(key)
      this.installRequests.delete(key)
      this.endBusy(key)
    }
  }

  /** 轮询后端安装阶段；请求结束 / 取消后停止。 */
  private startStagePolling(key: string, requestId: string): void {
    const host = this.host
    if (host === null) return
    const tick = async (): Promise<void> => {
      try {
        const rows = await host.installStatus()
        const row = rows.find((item) => item.requestId === requestId)
        this.store.update((draft) => {
          if (row === undefined) {
            if (draft.stages[key] === undefined) return
            const stages = { ...draft.stages }
            delete stages[key]
            draft.stages = stages
            return
          }
          if (draft.stages[key] === row.stage) return
          draft.stages = { ...draft.stages, [key]: row.stage }
        })
      } catch {
        /* 进度轮询是旁路，失败不影响安装 */
      }
    }
    void tick()
    const timer = window.setInterval(() => {
      void tick()
    }, 500)
    this.stageTimers.set(key, timer)
  }

  private stopStagePolling(key: string): void {
    const timer = this.stageTimers.get(key)
    if (timer !== undefined) {
      window.clearInterval(timer)
      this.stageTimers.delete(key)
    }
    this.store.update((draft) => {
      if (draft.stages[key] === undefined) return
      const stages = { ...draft.stages }
      delete stages[key]
      draft.stages = stages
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
    // 去重键带上目标状态：连点「启用 → 停用」时第二次不能被第一次的 promise 吞掉，
    // 否则最终状态会停在第一次的结果上。
    return this.dedupe(`${id}:${enabled}`, async () => {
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

  /**
   * 更新插件。后端会先备份旧目录，失败自动恢复；成功后浏览器端需要
   * 先卸载旧 bundle 再装载新 bundle，否则模块图里还是旧 factory。
   */
  async update(id: string, version?: string): Promise<InstalledPluginEntry> {
    const host = this.host
    if (host === null) throw new Error('插件市场未连接后端')
    return this.dedupe(`${id}:update`, async () => {
      this.beginBusy(id, 'update')
      try {
        return await this.enqueue(async () => {
          const entry = await host.update(id, version)
          try {
            await pluginRuntime.unload(id)
            await pluginRuntime.load(entry)
          } catch (error) {
            console.error(`[wexora] 插件 ${id} 更新后浏览器端装载失败:`, error)
          }
          await this.refresh()
          return entry
        })
      } finally {
        this.endBusy(id)
      }
    })
  }

  /** 回滚到更新前的备份目录。 */
  async rollback(id: string): Promise<InstalledPluginEntry> {
    const host = this.host
    if (host === null) throw new Error('插件市场未连接后端')
    return this.dedupe(`${id}:rollback`, async () => {
      this.beginBusy(id, 'rollback')
      try {
        return await this.enqueue(async () => {
          const entry = await host.rollback(id)
          try {
            await pluginRuntime.unload(id)
            await pluginRuntime.load(entry)
          } catch (error) {
            console.error(`[wexora] 插件 ${id} 回滚后浏览器端装载失败:`, error)
          }
          await this.refresh()
          return entry
        })
      } finally {
        this.endBusy(id)
      }
    })
  }

  /** 只读：复算目录指纹。 */
  async verify(id: string): Promise<{ ok: boolean; expected: string | null; actual: string; reason?: string }> {
    const host = this.host
    if (host === null) throw new Error('插件市场未连接后端')
    return this.dedupe(`${id}:verify`, async () => {
      this.beginBusy(id, 'verify')
      try {
        return await host.verify(id)
      } finally {
        this.endBusy(id)
      }
    })
  }

  /** 只读：权限声明 / 静态扫描 / 签名审计。 */
  async audit(id: string): Promise<PluginAuditResult> {
    const host = this.host
    if (host === null) throw new Error('插件市场未连接后端')
    return this.dedupe(`${id}:audit`, async () => {
      this.beginBusy(id, 'audit')
      try {
        return await host.audit(id)
      } finally {
        this.endBusy(id)
      }
    })
  }

  /** 行表 patch 忽略项。 */
  async patchWarnings(): Promise<string[]> {
    const host = this.host
    if (host === null) return []
    return host.patchWarnings()
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }
}

/** 全局唯一 store：插件域两个页面与对话域装配层共享。 */
export const installedStore = new InstalledStore()
