/**
 * U-14：共享轮询中枢（单一事实源 + 引用计数订阅）。
 *
 * 解决「每个面板各自 setInterval」导致的同 key 并发轮询风暴：
 *   - 同一个 key 无论多少订阅者，共享同一个定时器与同一个 in-flight 请求；
 *   - 后挂载的订阅者立即拿到已缓存的 snapshot，不再触发额外请求；
 *   - 引用归零立即停止定时器、作废未完成的回写（不再空转）；
 *   - 页面隐藏时跳过周期请求，切回可见时所有活跃 key 各补一次；
 *   - 写操作后调 `invalidate(key)` 立即刷新（in-flight 期间合并为一次尾随刷新）。
 *
 * 核心不依赖 React / DOM（`document` 只在存在时读取），方便单测用 fake timers 精确断言。
 */

export interface PollSnapshot<T> {
  data: T | undefined
  error: unknown
  loading: boolean
  /** 成功完成的轮次（失败也递增结算，确保快照引用变化）。 */
  revision: number
}

const EMPTY_SNAPSHOT: PollSnapshot<never> = { data: undefined, error: undefined, loading: false, revision: 0 }

interface PollEntry {
  key: string
  intervalMs: number
  fetcher: () => Promise<unknown> | unknown
  /** 后台通知等订阅者要求页面隐藏时仍继续轮询（普通 UI 轮询默认隐藏暂停）。 */
  background: boolean
  snapshot: PollSnapshot<unknown>
  timer: ReturnType<typeof setTimeout> | undefined
  inflight: boolean
  queued: boolean
  stopped: boolean
  listeners: Set<() => void>
}

export interface PollHubOptions {
  isVisible?: () => boolean
}

export class PollHub {
  private readonly entries = new Map<string, PollEntry>()
  private readonly isVisible: () => boolean
  private visibilityBound = false

  constructor(options: PollHubOptions = {}) {
    this.isVisible =
      options.isVisible ??
      (() => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'))
    if (typeof document !== 'undefined' && options.isVisible === undefined) {
      document.addEventListener('visibilitychange', this.onVisibilityChange)
      this.visibilityBound = true
    }
  }

  private readonly onVisibilityChange = (): void => {
    if (!this.isVisible()) return
    for (const entry of this.entries.values()) {
      if (!entry.stopped && entry.snapshot.revision > 0) void this.run(entry)
    }
  }

  /** 订阅一个轮询 key；同一 key 的多个订阅者共享一次周期请求。 */
  subscribe<T>(
    key: string,
    fetcher: () => Promise<T> | T,
    intervalMs: number,
    listener: () => void,
    options?: { background?: boolean },
  ): () => void {
    let entry = this.entries.get(key)
    if (entry === undefined) {
      entry = {
        key,
        intervalMs,
        fetcher: fetcher as () => Promise<unknown> | unknown,
        background: options?.background === true,
        snapshot: { data: undefined, error: undefined, loading: true, revision: 0 },
        timer: undefined,
        inflight: false,
        queued: false,
        stopped: false,
        listeners: new Set(),
      }
      this.entries.set(key, entry)
      entry.listeners.add(listener)
      void this.run(entry)
    } else {
      entry.listeners.add(listener)
      if (options?.background === true && !entry.background) {
        entry.background = true
        this.schedule(entry)
      }
      if (intervalMs < entry.intervalMs) {
        entry.intervalMs = intervalMs
        this.schedule(entry)
      }
    }

    let active = true
    return () => {
      if (!active || entry === undefined) return
      active = false
      entry.listeners.delete(listener)
      if (entry.listeners.size === 0) this.stop(entry)
    }
  }

  getSnapshot<T>(key: string): PollSnapshot<T> {
    const entry = this.entries.get(key)
    return (entry?.snapshot as PollSnapshot<T> | undefined) ?? EMPTY_SNAPSHOT
  }

  /** 立即刷新指定 key（多个调用点在同一 in-flight 期间触发也只合并执行一次尾随刷新）。 */
  invalidate(key: string): void {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.stopped) return
    void this.run(entry)
  }

  /** 手动拉取成功后把最新数据写回中枢，所有订阅者共享这一次结果，不再各拉一遍。 */
  publish<T>(key: string, value: T): void {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.stopped) return
    entry.snapshot = { data: value, error: undefined, loading: false, revision: entry.snapshot.revision + 1 }
    for (const listener of [...entry.listeners]) {
      try {
        listener()
      } catch {
        /* 忽略单个订阅者异常 */
      }
    }
  }

  /** 供测试与卸载使用：清空全部条目并移除全局监听。 */
  dispose(): void {
    for (const entry of [...this.entries.values()]) this.stop(entry)
    if (this.visibilityBound && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange)
      this.visibilityBound = false
    }
  }

  activeKeys(): string[] {
    return [...this.entries.keys()]
  }

  private stop(entry: PollEntry): void {
    entry.stopped = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
    this.entries.delete(entry.key)
  }

  private schedule(entry: PollEntry): void {
    if (entry.stopped) return
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.run(entry)
    }, entry.intervalMs)
  }

  private async run(entry: PollEntry): Promise<void> {
    if (entry.stopped) return
    if (entry.inflight) {
      entry.queued = true
      return
    }
    if (!entry.background && !this.isVisible() && entry.snapshot.revision > 0) {
      this.schedule(entry)
      return
    }
    entry.inflight = true
    const emit = (): void => {
      for (const listener of [...entry.listeners]) {
        try {
          listener()
        } catch {
          // 单个订阅者抛错不影响其余订阅者。
        }
      }
    }
    try {
      const result = await entry.fetcher()
      if (entry.stopped) return
      entry.snapshot = { data: result, error: undefined, loading: false, revision: entry.snapshot.revision + 1 }
    } catch (error) {
      if (entry.stopped) return
      entry.snapshot = {
        data: entry.snapshot.data,
        error,
        loading: false,
        revision: entry.snapshot.revision + 1,
      }
    } finally {
      entry.inflight = false
    }
    if (entry.stopped) return
    emit()
    if (entry.queued && entry.listeners.size > 0) {
      entry.queued = false
      void this.run(entry)
    } else if (entry.listeners.size > 0) {
      this.schedule(entry)
    }
  }
}

/** 全局共享实例：所有使用 `usePoll` 的面板默认挂到同一实例。 */
export const sharedPollHub = new PollHub()
