import { describe, expect, it } from 'vitest'
import {
  formatWaitingAge,
  needsMeBadge,
  needsMeSummary,
  normalizeNeedsMeItems,
  type NeedsMeItem,
} from '../needs-me-utils'
import {
  formatTokenCount,
  normalizeBreakdownRows,
  occupancyPercent,
  pressureReading,
} from '../context-compact-utils'

describe('B3：Needs Me 纯展示逻辑', () => {
  const items: NeedsMeItem[] = [
    {
      kind: 'question',
      key: 'question:q2',
      sessionId: 's2',
      sessionTitle: '会话 B',
      rpcId: 'q2',
      detached: true,
      createdAt: 2_000,
      questions: [
        { id: 'a', question: '第一题' },
        { id: 'b', question: '第二题' },
      ],
    },
    {
      kind: 'approval',
      key: 'approval:ap1',
      sessionId: 's1',
      sessionTitle: '会话 A',
      approvalId: 'ap1',
      toolName: 'run_command',
      target: 'npm test',
      createdAt: 1_000,
    },
  ]

  it('去重并按等待时间从早到晚排序', () => {
    const merged = normalizeNeedsMeItems([items[0]!, items[1]!, items[0]!])
    expect(merged).toHaveLength(2)
    expect(merged[0]?.key).toBe('approval:ap1')
    expect(merged[1]?.key).toBe('question:q2')
  })

  it('徽标区分审批、提问与后台待答；摘要带多题数量与工具名', () => {
    expect(needsMeBadge(items[0])).toEqual({ label: '后台待答', tone: 'detached' })
    expect(needsMeBadge(items[1])).toEqual({ label: '审批', tone: 'approval' })
    expect(needsMeSummary(items[0])).toBe('第一题（共 2 题）')
    expect(needsMeSummary(items[1])).toContain('执行命令')
  })

  it('等待时长文案阶梯正确', () => {
    const now = 100 * 60_000
    expect(formatWaitingAge(now - 10_000, now)).toBe('刚刚')
    expect(formatWaitingAge(now - 90_000, now)).toBe('1 分钟')
    expect(formatWaitingAge(now - 5 * 60_000, now)).toBe('5 分钟')
    expect(formatWaitingAge(now - 3 * 3_600_000, now)).toBe('3 小时')
  })
})

describe('上下文占用环与 compact 明细纯逻辑', () => {
  it('token 数字格式化与百分比边界', () => {
    expect(formatTokenCount(800)).toBe('800')
    expect(formatTokenCount(12_400)).toBe('12.4k')
    expect(formatTokenCount(128_000)).toBe('128k')
    expect(formatTokenCount(1_000_000)).toBe('1M')
    expect(occupancyPercent(45_000, 100_000)).toBe(45)
    expect(occupancyPercent(150_000, 100_000)).toBe(100)
    expect(occupancyPercent(10, 0)).toBe(0)
  })

  it('优先读 projectedTokens 占用估算；缺失时不显示环数据', () => {
    expect(pressureReading({ projectedTokens: 20_000, pressureTokens: 10_000, contextWindow: 100_000 })).toEqual({
      usedTokens: 20_000,
      contextWindow: 100_000,
    })
    expect(pressureReading({ pressureTokens: 10_000 })).toBeNull()
  })

  it('分项优先用后端四类明细，缺失时回落官方三类投影', () => {
    const rows = normalizeBreakdownRows([
      { kind: 'tools', tokens: 5_000 },
      { kind: 'system', tokens: 3_000 },
    ])
    expect(rows.map((r) => r.label)).toEqual(['工具定义', '系统提示与规则'])

    const fallback = normalizeBreakdownRows(undefined, { systemTokens: 100, toolsTokens: 200, messageTokens: 700 })
    expect(fallback).toHaveLength(3)
    expect(fallback[2]?.label).toBe('对话与消息')
  })
})
