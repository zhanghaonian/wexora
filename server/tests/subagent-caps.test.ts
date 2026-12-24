import { describe, expect, it } from 'vitest'
import { intersectCapabilities, isNarrowed } from '../src/services/subagentCaps.js'

describe('子智能体能力交集（P1-8 / P4-7）', () => {
  it('工具取交、沙箱取严', () => {
    const merged = intersectCapabilities(
      { tools: ['a', 'b', 'c'], sandbox: 'workspace' },
      { tools: ['b', 'c', 'd'], sandbox: 'full' },
    )
    expect(merged.tools).toEqual(['b', 'c'])
    expect(merged.sandbox).toBe('workspace')
  })

  it('写范围取交', () => {
    const merged = intersectCapabilities(
      { writeScope: ['/w/src', '/w/docs'] },
      { writeScope: ['/w/docs', '/w/tmp'] },
    )
    expect(merged.writeScope).toEqual(['/w/docs'])
  })

  it('父未限制则继承子声明', () => {
    const merged = intersectCapabilities({}, { tools: ['x'], sandbox: 'full' })
    expect(merged.tools).toEqual(['x'])
    expect(merged.sandbox).toBe('full')
  })

  it('沙箱取严（none < workspace < full）', () => {
    expect(intersectCapabilities({ sandbox: 'full' }, { sandbox: 'none' }).sandbox).toBe('none')
    expect(intersectCapabilities({ sandbox: 'none' }, { sandbox: 'full' }).sandbox).toBe('none')
  })

  it('交集为空时工具为空数组', () => {
    const merged = intersectCapabilities({ tools: ['a'] }, { tools: ['b'] })
    expect(merged.tools).toEqual([])
  })

  it('isNarrowed 检测被收窄', () => {
    expect(
      isNarrowed({ tools: ['a', 'b'] }, { tools: ['a', 'b', 'c'] }),
    ).toBe(true)
    expect(isNarrowed({ tools: ['a', 'b', 'c'] }, { tools: ['a'] })).toBe(false)
    expect(isNarrowed({ sandbox: 'workspace' }, { sandbox: 'full' })).toBe(true)
  })
})