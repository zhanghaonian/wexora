import { describe, expect, it } from 'vitest'
import {
  childIdsFromResultText,
  childStatusBadge,
  filterDelegationChildren,
  formatDurationShort,
  overallDelegationState,
  summarizeArgs,
  type SubagentDetailItem,
} from '../subagent-card-utils'

function item(overrides: Partial<SubagentDetailItem>): SubagentDetailItem {
  return {
    childSessionId: 's-child-1',
    parentSessionId: 's-parent',
    label: '审查认证模块',
    role: '安全审查员',
    model: 'claude-sonnet-4',
    provider: 'anthropic',
    status: 'running',
    activity: 'running',
    tokens: 1200,
    cost: 0.01,
    turn: 1,
    parentToolCallId: 'call-a',
    createdAt: 1000,
    updatedAt: 3000,
    durationMs: 2000,
    text: '正在读取 auth.ts',
    finalText: '',
    hasChildren: false,
    ...overrides,
  }
}

describe('子智能体委派卡纯逻辑', () => {
  it('childIdsFromResultText 同时识别 JSON childSessionId 与会话 id 形态并去重', () => {
    const text = '{"childSessionId":"s-abc123-def456"} 以及 s-xyz789-111222 再提一次 s-abc123-def456'
    expect(childIdsFromResultText(text)).toEqual(['s-abc123-def456', 's-xyz789-111222'])
  })

  it('精确 parentToolCallId 归属优先：两张并发委派卡互不串卡，且按创建时间升序', () => {
    const all = [
      item({ childSessionId: 's-b2', parentToolCallId: 'call-b', createdAt: 300 }),
      item({ childSessionId: 's-a2', parentToolCallId: 'call-a', createdAt: 200 }),
      item({ childSessionId: 's-a1', parentToolCallId: 'call-a', createdAt: 100 }),
    ]
    const forA = filterDelegationChildren(all, {
      callId: 'call-a',
      toolName: 'task_parallel',
      resultText: '{"childSessionId":"s-b2"}',
    })
    expect(forA.map((c) => c.childSessionId)).toEqual(['s-a1', 's-a2'])
  })

  it('无精确匹配时按结果文本 childSessionId 回落；旧单 task 数据可按任务摘要兜底', () => {
    const all = [
      item({ childSessionId: 's-abc123-def456', parentToolCallId: '', label: '历史旧委派', createdAt: 100 }),
      item({ childSessionId: 's-other-1', parentToolCallId: '', label: '整理登录页样式说明文档', createdAt: 200 }),
    ]
    const byResult = filterDelegationChildren(all, {
      callId: 'call-new',
      toolName: 'task_parallel',
      resultText: '已启动 {"childSessionId":"s-abc123-def456"}',
    })
    expect(byResult.map((c) => c.childSessionId)).toEqual(['s-abc123-def456'])

    const byPrompt = filterDelegationChildren(all, {
      callId: 'call-new',
      toolName: 'task',
      resultText: '',
      promptPreview: '整理登录页样式说明文档',
    })
    expect(byPrompt.map((c) => c.childSessionId)).toEqual(['s-other-1'])
  })

  it('childStatusBadge 区分启动中 / 运行中 / 已停止（含乐观停止）/ 失败 / 已完成', () => {
    expect(childStatusBadge(item({ turn: 0, text: '' })).label).toBe('启动中')
    expect(childStatusBadge(item({ turn: 1, text: '已读文件' }))).toEqual({ label: '运行中', tone: 'running' })
    expect(childStatusBadge(item({ status: 'done', activity: 'inactive' })).tone).toBe('done')
    expect(childStatusBadge(item({ status: 'error', activity: 'inactive' })).tone).toBe('error')
    expect(childStatusBadge(item({ status: 'aborted' })).label).toBe('已停止')
    expect(childStatusBadge(item({ status: 'running' }), true).label).toBe('已停止')
  })

  it('overallDelegationState 覆盖运行计数、部分完成、全取消优先与失败', () => {
    const kids = [
      item({ childSessionId: 'c1', status: 'done', activity: 'inactive' }),
      item({ childSessionId: 'c2', status: 'running' }),
      item({ childSessionId: 'c3', status: 'running' }),
    ]
    expect(overallDelegationState(true, false, kids, '')).toEqual({ state: 'running', label: '运行中 1/3' })
    expect(
      overallDelegationState(
        false,
        false,
        [kids[0]!, item({ childSessionId: 'c2', status: 'aborted' })],
        '',
      ),
    ).toEqual({ state: 'partial', label: '部分完成 1/2' })
    expect(
      overallDelegationState(
        false,
        true,
        [item({ childSessionId: 'c1', status: 'aborted' }), item({ childSessionId: 'c2', status: 'aborted' })],
        '',
      ),
    ).toEqual({ state: 'aborted', label: '已取消' })
    expect(overallDelegationState(false, true, [], '')).toEqual({ state: 'error', label: '失败' })
  })

  it('summarizeArgs 与 formatDurationShort 输出紧凑可读摘要', () => {
    expect(summarizeArgs('task', { role: '实现者', description: '补齐登录接口' })).toBe('实现者 · 补齐登录接口')
    expect(summarizeArgs('task_parallel', { tasks: [{ description: '跑单元测试' }, { description: '跑类型检查' }] })).toBe(
      '2 个并行子任务（跑单元测试 等）',
    )
    expect(summarizeArgs('orchestrate', { roles: [{ name: '架构师' }, { name: '实现者' }] })).toBe('2 个角色协作：架构师、实现者')
    expect(formatDurationShort(0)).toBe('<1s')
    expect(formatDurationShort(4_200)).toBe('4s')
    expect(formatDurationShort(65_000)).toBe('1m 5s')
    expect(formatDurationShort(120_000)).toBe('2m')
  })
})
