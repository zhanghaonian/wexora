import { describe, expect, it } from 'vitest'
import { buildSideChatItems, toolArgsSummary } from '../side-chat-model'
import { getReviewMark, reviewItemKey, setReviewMark, subscribeReview } from '../diff-review-store'

describe('buildSideChatItems（Side Chat 消息折叠）', () => {
  it('用户与助手消息按序排列，忽略 assistant/chunk 防止重复', () => {
    const items = buildSideChatItems([
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 2, surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '帮我看看这段代码' }] } } },
      { type: 'assistant/chunk', seq: 3, data: { text: '片段' } },
      { type: 'assistant/message', seq: 4, surfaceOp: 'append', data: { turn: 1, message: { content: [{ type: 'text', text: '结论如下' }] } } },
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'assistant'])
    expect(items[0]).toMatchObject({ text: '帮我看看这段代码' })
    expect(items[1]).toMatchObject({ text: '结论如下' })
  })

  it('工具调用与结果按 callId 配对更新状态与错误标记', () => {
    const items = buildSideChatItems([
      { type: 'tool/call', seq: 10, data: { callId: 'c1', name: 'run_command', arguments: JSON.stringify({ command: 'npm test' }) } },
      { type: 'tool/call', seq: 11, data: { callId: 'c2', name: 'read_file', arguments: { path: 'a.ts' } } },
      { type: 'tool/result', seq: 12, data: { callId: 'c1', error: 'exit 1' } },
      { type: 'tool/result', seq: 13, data: { callId: 'c2', output: { text: 'file body' } } },
    ])
    expect(items).toHaveLength(2)
    const t1 = items[0]
    if (t1?.kind === 'tool') {
      expect(t1.done).toBe(true)
      expect(t1.isError).toBe(true)
      expect(t1.summary).toBe('npm test')
    }
    const t2 = items[1]
    if (t2?.kind === 'tool') {
      expect(t2.done).toBe(true)
      expect(t2.isError).toBe(false)
      expect(t2.resultText).toBe('file body')
    }
  })

  it('toolArgsSummary 截断超长参数并保持单行', () => {
    const s = toolArgsSummary(JSON.stringify({ prompt: 'x'.repeat(200) }))
    expect(s.length).toBeLessThanOrEqual(91)
    expect(toolArgsSummary('not json\nwith newline')).toBe('not json\nwith newline'.replace(/\s+/g, ' '))
  })
})

describe('diff-review-store（跨卡片审阅状态同步）', () => {
  it('key 对内容敏感，set/get/subscribe 行为一致', () => {
    const k1 = reviewItemKey('s1', 'a.ts', 'old', 'new')
    const k2 = reviewItemKey('s1', 'a.ts', 'old', 'new2')
    expect(k1).not.toBe(k2)

    let notified = 0
    const unsub = subscribeReview(() => {
      notified += 1
    })
    setReviewMark(k1, 'accepted')
    expect(getReviewMark(k1)).toBe('accepted')
    setReviewMark(k1, undefined)
    expect(getReviewMark(k1)).toBeUndefined()
    unsub()
    expect(notified).toBe(2)
  })
})
