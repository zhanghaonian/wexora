import { describe, expect, it } from 'vitest'
import { filterModelGroups, formatContextDescription } from '../model-select-utils'

describe('filterModelGroups', () => {
  const groups = [
    {
      id: 'longcat',
      name: 'LongCat',
      models: [
        { id: 'LongCat-2.5', name: 'LongCat-2.5' },
        { id: 'LongCat-2.6-Flash-Preview', name: 'LongCat-2.6-Flash-Preview' },
      ],
    },
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek-V4' }],
    },
  ]

  it('空查询返回全部非空分组与全部模型', () => {
    const res = filterModelGroups(groups, '')
    expect(res).toHaveLength(2)
    expect(res[0]?.models).toHaveLength(2)
  })

  it('按模型名大小写不敏感过滤，空匹配组被剔除', () => {
    const res = filterModelGroups(groups, 'flash')
    expect(res).toHaveLength(1)
    expect(res[0]?.id).toBe('longcat')
    expect(res[0]?.models.map((m) => m.id)).toEqual(['LongCat-2.6-Flash-Preview'])
  })

  it('按提供方名命中时保留该提供方全部模型', () => {
    const res = filterModelGroups(groups, 'deepseek')
    expect(res).toHaveLength(1)
    expect(res[0]?.models).toHaveLength(1)
  })
})

describe('formatContextDescription', () => {
  it('格式化 1M / 128K 等常见窗口大小', () => {
    expect(formatContextDescription(1_048_576)).toBe('上下文 1.05M')
    expect(formatContextDescription(1_000_000)).toBe('上下文 1M')
    expect(formatContextDescription(128_000)).toBe('上下文 128K')
  })

  it('非法数值返回 undefined', () => {
    expect(formatContextDescription(0)).toBeUndefined()
    expect(formatContextDescription(undefined)).toBeUndefined()
  })
})
