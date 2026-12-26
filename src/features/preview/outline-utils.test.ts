import { describe, expect, it } from 'vitest'
import {
  buildOutlineItemsFromEvents,
  computeTodoProgress,
  extractLatestTodoWrite,
  extractUserText,
  filterOutlineItems,
  formatOutlineTime,
  mergeOutlineItems,
  parseGoalSummary,
  pickDomIndexForItem,
} from './outline-utils'

const wrap = (event: Record<string, unknown>): { event: Record<string, unknown> } => ({ event })

describe('outline-utils', () => {
  it('extractUserText 兼容字符串与 content blocks，空文本附件给占位', () => {
    expect(extractUserText('  帮我\n 看看  ')).toBe('帮我 看看')
    expect(
      extractUserText([
        { type: 'text', text: '第一段' },
        { type: 'text', text: '第二段' },
      ]),
    ).toBe('第一段 第二段')
    expect(extractUserText([{ type: 'image', data: 'abc' }])).toBe('[图片 / 附件]')
    expect(extractUserText([])).toBe('')
  })

  it('buildOutlineItemsFromEvents 跟踪轮号、跳过 replace 与非用户插件上下文、标记 Goal 自动续跑', () => {
    const items = buildOutlineItemsFromEvents([
      wrap({ type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } }),
      wrap({
        type: 'user/message',
        seq: 2,
        time: 110,
        data: { id: 'm1', content: [{ type: 'text', text: '第一轮问题' }], source: { kind: 'user' } },
      }),
      wrap({
        type: 'user/message',
        seq: 3,
        time: 120,
        data: { id: 'ctx', content: '插件注入记忆', source: { kind: 'plugin' } },
      }),
      wrap({
        type: 'user/message',
        seq: 4,
        time: 130,
        surfaceOp: 'replace',
        data: { id: 'comp', content: '压缩摘要', source: { kind: 'plugin' } },
      }),
      wrap({ type: 'turn/start', seq: 10, time: 200, data: { turn: 2 } }),
      wrap({
        type: 'user/message',
        seq: 11,
        time: 210,
        data: { id: 'm2', content: '继续完成目标：整理报告', source: { kind: 'user' } },
      }),
    ])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ seq: 2, messageId: 'm1', turn: 1, text: '第一轮问题', auto: false })
    expect(items[1]).toMatchObject({ seq: 11, messageId: 'm2', turn: 2, auto: true })
  })

  it('mergeOutlineItems 按 seq 去重覆盖并推进游标（增量轮询不重复、轮号延续）', () => {
    const first = buildOutlineItemsFromEvents([
      wrap({ type: 'turn/start', seq: 5, data: { turn: 4 } }),
      wrap({ type: 'user/message', seq: 6, time: 1, data: { id: 'a', content: '甲', source: { kind: 'user' } } }),
    ])
    const incoming = buildOutlineItemsFromEvents(
      [
        wrap({ type: 'user/message', seq: 6, time: 2, data: { id: 'a', content: '甲（更新）', source: { kind: 'user' } } }),
        wrap({ type: 'user/message', seq: 12, time: 3, data: { id: 'b', content: '乙', source: { kind: 'user' } } }),
      ],
      4,
    )
    expect(incoming[0]?.turn).toBe(4)
    const merged = mergeOutlineItems(first, incoming)
    expect(merged.lastSeq).toBe(12)
    expect(merged.items.map((i) => i.text)).toEqual(['甲（更新）', '乙'])
  })

  it('pickDomIndexForItem：重复发「继续」时各自定位到对应第 k 个气泡', () => {
    const all = buildOutlineItemsFromEvents([
      wrap({ type: 'user/message', seq: 10, time: 1, data: { id: 'u1', content: '帮我重构一下' } }),
      wrap({ type: 'user/message', seq: 20, time: 2, data: { id: 'u2', content: '继续' } }),
      wrap({ type: 'user/message', seq: 30, time: 3, data: { id: 'u3', content: '继续' } }),
      wrap({ type: 'user/message', seq: 40, time: 4, data: { id: 'u4', content: '继续' } }),
    ])
    // DOM 只渲染了第 2、3、4 条（第 1 条在更早分页里）
    const domPartial = ['继续', '继续', '继续']
    expect(pickDomIndexForItem(all, 20, domPartial)).toBe(0)
    expect(pickDomIndexForItem(all, 30, domPartial)).toBe(1)
    // DOM 全部加载时：第 3 个「继续」定位到索引 3
    const domFull = ['帮我重构一下', '继续', '继续', '继续']
    expect(pickDomIndexForItem(all, 40, domFull)).toBe(3)
    expect(pickDomIndexForItem(all, 10, [])).toBe(-1)
    // 第 1 条尚未分页加载进 DOM 时必须返回 -1（不可按序号 0 误命中 DOM 首行）
    expect(pickDomIndexForItem(all, 10, domPartial)).toBe(-1)
  })

  it('filterOutlineItems 支持关键词与 #序号，computeTodoProgress 统计状态百分比', () => {
    const items = buildOutlineItemsFromEvents([
      wrap({ type: 'user/message', seq: 1, data: { id: '1', content: '修复登录 bug' } }),
      wrap({ type: 'user/message', seq: 2, data: { id: '2', content: '写单元测试' } }),
    ])
    expect(filterOutlineItems(items, 'BUG')).toHaveLength(1)
    expect(filterOutlineItems(items, '#2')[0]?.text).toBe('写单元测试')
    expect(filterOutlineItems(items, '')).toHaveLength(2)

    const progress = computeTodoProgress([
      { content: '需求梳理', status: 'completed' },
      { content: '编码实现', status: 'in_progress' },
      { content: '回归验证', status: 'pending' },
    ])
    expect(progress).toMatchObject({ total: 3, completed: 1, inProgress: 1, pending: 1, percent: 33 })
    expect(computeTodoProgress({ todos: [{ content: 'A', status: 'completed' }] }).percent).toBe(100)
    expect(computeTodoProgress(null).total).toBe(0)
  })

  it('extractLatestTodoWrite / parseGoalSummary / formatOutlineTime 基础契约', () => {
    const todos = extractLatestTodoWrite([
      wrap({ type: 'todo/write', seq: 1, data: { todos: [{ content: '旧', status: 'pending' }] } }),
      wrap({ type: 'todo/write', seq: 9, data: { todos: [{ content: '新', status: 'in_progress' }] } }),
    ])
    expect(Array.isArray(todos) && (todos[0] as { content: string }).content).toBe('新')

    expect(
      parseGoalSummary({ goal: { objective: ' 完成交付 ', phase: 'active', maxGoalRounds: 5 }, roundsStarted: 2 }),
    ).toEqual({ objective: '完成交付', phase: 'active', roundsStarted: 2 })
    expect(parseGoalSummary(null)).toBeNull()

    const sameDay = new Date('2026-12-25T09:36:00').getTime()
    expect(formatOutlineTime(sameDay, sameDay)).toBe('09:36')
  })
})
