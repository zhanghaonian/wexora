import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

let apply: (ctx: never) => void

beforeAll(async () => {
  vi.stubGlobal('window', {})
  const mod = await import('../../pages/plugin')
  apply = mod.apply
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('页面覆盖层插件注册时序', () => {
  it('绑定 slots 实例 this 并等待 shell.overlay 声明后再注册 PageHost', () => {
    const disposer = vi.fn()
    const register = vi.fn(function (this: unknown, _options: unknown, _component: unknown) {
      // 模拟框架真实行为：register 内读取 this.ctx（this 必须等于 slots 实例）。
      expect(this).toBe(slots)
      return disposer
    })
    let overlayInjectCb: (() => () => void) | undefined
    const inject = vi.fn((key: string, cb: () => () => void) => {
      expect(key).toBe('shell.overlay')
      overlayInjectCb = cb
      return vi.fn()
    })
    const slots = { inject, register }
    const ctx = {
      get: vi.fn(() => undefined),
      slots,
    }

    apply(ctx as never)
    expect(inject).toHaveBeenCalledTimes(1)
    expect(register).not.toHaveBeenCalled()
    expect(overlayInjectCb).toBeDefined()

    const disposeResult = overlayInjectCb!()
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0]).toMatchObject({ name: 'shell.overlay', id: 'wexora-page' })
    expect(disposeResult).toBe(disposer)
  })
})
