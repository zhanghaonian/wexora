import { useCallback, useRef, useSyncExternalStore } from 'react'
import { sharedPollHub, type PollHub, type PollSnapshot } from './poll-hub'

export interface UsePollResult<T> extends PollSnapshot<T> {
  /** 立即刷新该 key（同 in-flight 合并，不会并发叠加）。 */
  refresh: () => void
}

/**
 * U-14：订阅共享轮询中枢的 React Hook。
 *
 * 注意：
 *  - 同一个资源必须用同一个 `key`（把参数编进 key，如 `bot.items:${botId}`）；
 *  - `fetcher` 变化通过 ref 吸收，不会引起重订阅或重复立即请求；
 *  - 同一 key 的多个组件共享一次周期请求，最后一个订阅者卸载后定时器即停。
 */
export function usePoll<T>(
  key: string,
  fetcher: () => Promise<T> | T,
  intervalMs: number,
  options: { enabled?: boolean; hub?: PollHub; background?: boolean } = {},
): UsePollResult<T> {
  const { enabled = true, hub = sharedPollHub, background = false } = options
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  const subscribe = useCallback(
    (notify: () => void) => (enabled ? hub.subscribe(key, () => fetcherRef.current(), intervalMs, notify, { background }) : () => {}),
    [hub, key, intervalMs, enabled, background],
  )
  const getSnapshot = useCallback(() => hub.getSnapshot<T>(key), [hub, key])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const refresh = useCallback(() => hub.invalidate(key), [hub, key])
  return { ...snapshot, refresh }
}
