import { describe, expect, it } from 'vitest'
import {
  buildContextUsage,
  contextLevel,
  estimateMessage,
  estimateMessages,
  estimateTokens,
  estimateTools,
  modelContextWindow,
  occupancy,
} from '../src/services/contextBudget.js'

describe('contextBudget（E-5 逐文件覆盖）', () => {
  it('estimateTokens：空串、纯 ASCII、CJK 混合', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('abcde')).toBe(2)
    expect(estimateTokens('你好世界')).toBe(4)
    expect(estimateTokens('你好abcd')).toBe(3)
  })

  it('estimateMessage / estimateMessages：含 tool_calls 参数与空 tool_calls', () => {
    expect(estimateMessage({ role: 'user', content: 'abcd' })).toBe(1)
    expect(
      estimateMessage({
        role: 'assistant',
        content: '',
        tool_calls: [
          { function: { arguments: 'abcd' } },
          { function: { arguments: '你好世界' } },
        ],
      }),
    ).toBe(5)
    expect(estimateMessages([{ role: 'user', content: 'abcd' }, { role: 'user', content: 'efgh' }])).toBe(2)
  })

  it('estimateTools 与 modelContextWindow：命中自定义窗口、非正窗口回退、未登记回退 128K', () => {
    expect(estimateTools([{ name: 't', description: 'd', inputSchema: { type: 'object' } }])).toBeGreaterThan(0)
    const providers = [{ models: [{ id: 'm1', contextWindow: 64_000 }, { id: 'm0', contextWindow: 0 }] }]
    expect(modelContextWindow('m1', providers)).toBe(64_000)
    expect(modelContextWindow('m0', providers)).toBe(128_000)
    expect(modelContextWindow('missing', providers)).toBe(128_000)
    expect(modelContextWindow('m1', [])).toBe(128_000)
  })

  it('buildContextUsage：默认/自定义 compactRatio、小窗口下限 1000、breakdown 降序', () => {
    const usage = buildContextUsage({
      system: 'a'.repeat(400),
      tools: [{ name: 't', description: 'x'.repeat(400), inputSchema: {} }],
      history: [{ role: 'user', content: 'b'.repeat(200) }],
      userText: '你好',
      model: 'm',
      window: 100_000,
    })
    expect(usage.estimated).toBe(true)
    expect(usage.compactAt).toBe(80_000)
    expect(usage.usedTokens).toBeGreaterThan(0)
    const tokens = usage.breakdown.map((b) => b.tokens)
    expect([...tokens].sort((a, b) => b - a)).toEqual(tokens)

    const tiny = buildContextUsage({ system: '', tools: [], history: [], userText: '', model: 'm', window: 100, compactRatio: 0.5 })
    expect(tiny.compactAt).toBe(1000)
  })

  it('X-9：传 memory 时拆出独立 memory 分项且不重复计入 usedTokens', () => {
    const baseInput = {
      system: '系统指令前缀\n' + '记忆内容行\n'.repeat(20),
      tools: [],
      history: [],
      userText: 'hi',
      model: 'm',
      window: 100_000,
    }
    const withoutMemory = buildContextUsage(baseInput)
    const withMemory = buildContextUsage({ ...baseInput, memory: '记忆内容行\n'.repeat(20) })
    const memItem = withMemory.breakdown.find((b) => b.kind === 'memory')
    const sysItem = withMemory.breakdown.find((b) => b.kind === 'system')
    expect(memItem).toBeDefined()
    expect(memItem!.tokens).toBeGreaterThan(0)
    expect(sysItem).toBeDefined()
    expect(sysItem!.tokens).toBe(withoutMemory.breakdown.find((b) => b.kind === 'system')!.tokens - memItem!.tokens)
    expect(withMemory.usedTokens).toBe(withoutMemory.usedTokens)
    // 不传 memory 时不新增 memory 分项（向后兼容旧调用）
    expect(withoutMemory.breakdown.some((b) => b.kind === 'memory')).toBe(false)
  })

  it('occupancy 与 contextLevel：undefined、零窗口、normal/warn/critical 各分支', () => {
    expect(occupancy(undefined)).toBeUndefined()
    expect(contextLevel(undefined)).toBe('normal')
    const base = { window: 1000, compactAt: 800, estimated: true, breakdown: [], model: 'm' }
    expect(occupancy({ ...base, window: 0, usedTokens: 10 })).toBeUndefined()
    expect(contextLevel({ ...base, window: 0, usedTokens: 500_000 })).toBe('critical')
    expect(occupancy({ ...base, usedTokens: 2000 })).toBe(1)
    expect(contextLevel({ ...base, usedTokens: 100 })).toBe('normal')
    expect(contextLevel({ ...base, usedTokens: 500 })).toBe('warn')
    expect(contextLevel({ ...base, usedTokens: 800 })).toBe('critical')
    // 窗口很大但绝对量超阈值
    expect(contextLevel({ ...base, window: 10_000_000, usedTokens: 200_000 })).toBe('warn')
    expect(contextLevel({ ...base, window: 10_000_000, usedTokens: 500_000 })).toBe('critical')
  })
})
