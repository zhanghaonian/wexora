import { describe, expect, it } from 'vitest'
import { describeSteerStatus } from '../steer-status-utils'

describe('B1：插话状态带文案逻辑', () => {
  it('有待注入插话时优先展示插话送达说明', () => {
    const info = describeSteerStatus(true, 2, 1)
    expect(info?.kind).toBe('steering')
    expect(info?.text).toContain('1 条插话')
    expect(info?.text).toContain('不打断')
  })

  it('运行中仅有排队消息且无插话时提示快捷键分工', () => {
    const info = describeSteerStatus(true, 2, 0)
    expect(info?.kind).toBe('queue-hint')
    expect(info?.text).toContain('Ctrl+Enter')
  })

  it('空闲且无插话时不显示任何额外提示，保持界面干净', () => {
    expect(describeSteerStatus(false, 0, 0)).toBeNull()
    expect(describeSteerStatus(false, 3, 0)).toBeNull()
  })
})
