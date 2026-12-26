import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PollHub } from '@/features/shared/poll-hub'

describe('PollHub（U-14 共享轮询中枢）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('N 个订阅者共享同一 key 时只产生 1 个定时器与 1 次周期请求', async () => {
    const hub = new PollHub({ isVisible: () => true })
    const fetcher = vi.fn(async () => 'v1')
    const listeners = Array.from({ length: 5 }, () => vi.fn())
    const unsubs = listeners.map((fn) => hub.subscribe('shared', fetcher, 1000, fn))

    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(3000)
    // 初次 1 次 + 3 个周期 = 4 次（而不是 5 订阅者 × 4 = 20 次）
    expect(fetcher).toHaveBeenCalledTimes(4)
    for (const fn of listeners) expect(fn).toHaveBeenCalledTimes(4)
    expect(hub.getSnapshot<string>('shared').data).toBe('v1')
    expect(hub.getSnapshot<string>('shared').revision).toBe(4)

    for (const u of unsubs) u()
    expect(vi.getTimerCount()).toBe(0)
    expect(hub.activeKeys()).toEqual([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('部分退订不停表，全部退订后才停止；invalidate 立即刷新并合并并发调用', async () => {
    const hub = new PollHub({ isVisible: () => true })
    const box: { release?: (v: string) => void } = {}
    const fetcher = vi.fn(() => new Promise<string>((resolve) => { box.release = resolve }))
    const u1 = hub.subscribe('k', fetcher, 5000, () => {})
    const u2 = hub.subscribe('k', fetcher, 5000, () => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(1)

    // 首次完成后定时器开始调度；部分退订不停表，全部退订后才停止。
    box.release?.('init')
    await vi.advanceTimersByTimeAsync(0)
    u1()
    expect(vi.getTimerCount()).toBe(1)
    u2()
    expect(vi.getTimerCount()).toBe(0)

    const u3 = hub.subscribe('k', fetcher, 5000, () => {})
    expect(fetcher).toHaveBeenCalledTimes(2)
    // 上一次未完成时连续 invalidate 3 次，只记一次尾随刷新
    hub.invalidate('k')
    hub.invalidate('k')
    hub.invalidate('k')
    box.release?.('done')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(3)
    box.release?.('done2')
    await vi.advanceTimersByTimeAsync(0)
    u3()
    expect(vi.getTimerCount()).toBe(0)
    hub.dispose()
  })

  it('页面隐藏时周期跳过请求，错误时保留旧数据并继续调度', async () => {
    let visible = false
    const hub = new PollHub({ isVisible: () => visible })
    let calls = 0
    const fetcher = vi.fn(async () => {
      calls += 1
      if (calls === 1) return 'ok'
      if (calls === 2) throw new Error('boom')
      return 'ok2'
    })
    const u = hub.subscribe('vis', fetcher, 1000, () => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(fetcher).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3000)
    expect(fetcher).toHaveBeenCalledTimes(1) // 隐藏期间不请求

    visible = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(hub.getSnapshot<string>('vis').data).toBe('ok')
    expect(hub.getSnapshot<string>('vis').error).toBeInstanceOf(Error)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(hub.getSnapshot<string>('vis').data).toBe('ok2')
    u()
    hub.dispose()
  })
})
