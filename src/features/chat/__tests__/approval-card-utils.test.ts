import { describe, expect, it } from 'vitest'
import { approvalRiskBadge, buildApprovalValue, displayTarget, parseArgsDraft } from '../approval-card-utils'

describe('buildApprovalValue', () => {
  it('拒绝时只带基础字段（不带 scope / modifiedArgs）', () => {
    const r = buildApprovalValue({
      sessionId: 's1',
      approvalId: 'a1',
      approve: false,
      scope: 'session-similar',
      snapshotArgs: { a: 1 },
      editedDraft: '{"a":2}',
      editing: true,
    })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toEqual({ sessionId: 's1', approvalId: 'a1', outcome: 'rejected' })
  })

  it('允许且改参有变化时带 modifiedArgs 与 decisionScope；未改动时不带 modifiedArgs', () => {
    const unchanged = buildApprovalValue({
      sessionId: 's1',
      approvalId: 'a1',
      approve: true,
      scope: 'always-similar',
      snapshotArgs: { command: 'npm test' },
      editedDraft: '{\n  "command": "npm test"\n}',
      editing: true,
    })
    expect(unchanged.ok && unchanged.value.modifiedArgs).toBeUndefined()

    const dirty = buildApprovalValue({
      sessionId: 's1',
      approvalId: 'a1',
      approve: true,
      scope: 'once',
      snapshotArgs: { command: 'npm test' },
      editedDraft: '{"command":"npm run test:ci"}',
      editing: true,
    })
    expect(dirty.ok).toBe(true)
    if (dirty.ok) {
      expect(dirty.value.decisionScope).toBe('once')
      expect(dirty.value.modifiedArgs).toEqual({ command: 'npm run test:ci' })
    }
  })

  it('JSON 语法错误或不是对象时返回错误说明', () => {
    const bad = buildApprovalValue({
      sessionId: 's1',
      approvalId: 'a1',
      approve: true,
      scope: 'once',
      snapshotArgs: {},
      editedDraft: '{broken',
      editing: true,
    })
    expect(bad.ok).toBe(false)
    expect(parseArgsDraft('[1,2]').ok).toBe(false)
  })
})

describe('风险徽标与目标展示', () => {
  it('优先使用后端命令分级，缺失时按工具类型推断', () => {
    expect(approvalRiskBadge({ toolName: 'run_command', risk: { risk: 'high', reason: '递归删除' } }, '').level).toBe('high')
    expect(approvalRiskBadge({ toolName: 'write_file' }, '').level).toBe('medium')
    expect(approvalRiskBadge({ toolName: 'read_file' }, '').level).toBe('low')
  })

  it('超长命令保留首尾中段省略', () => {
    const s = displayTarget('x'.repeat(300), 100)
    expect(s.length).toBeLessThan(105)
    expect(s).toContain('…')
  })
})
