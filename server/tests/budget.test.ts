import { describe, expect, it } from 'vitest'
import { estimateCost, usageTokens } from '../src/llm/pricing.js'
import { estimateMessage, estimateMessages, estimateTokens, estimateTools, modelContextWindow } from '../src/services/contextBudget.js'

describe('estimateTokens', () => {
  it('空串为 0', () => {
    expect(estimateTokens('')).toBe(0)
  })

  it('英文按 4 字符/token 向上取整', () => {
    expect(estimateTokens('abcdefgh')).toBe(2)
    expect(estimateTokens('abcde')).toBe(2)
  })

  it('中文按 1 字/token', () => {
    expect(estimateTokens('你好世界')).toBe(4)
  })

  it('混合文本取两者之和', () => {
    expect(estimateTokens('abcd你好')).toBe(1 + 2)
  })
})

describe('estimateMessages / estimateTools', () => {
  it('消息累加（content + 序列化后的 tool_calls 长度）', () => {
    // 'abcd' → 1 token；tool_calls 缺省为 0，JSON.stringify(0) = '0' → 1 token
    expect(estimateMessages([{ role: 'user', content: 'abcd' }])).toBe(2)
  })

  it('工具结果按字符计入', () => {
    // 'abcdefgh' → 2 token，加上 JSON.stringify(0) = '0' → 1 token
    expect(estimateMessage({ role: 'tool', content: 'abcdefgh' })).toBe(3)
  })

  it('工具定义计入 name + description + schema', () => {
    expect(estimateTools([{ name: 'abcd', description: 'abcdefgh', inputSchema: {} }])).toBeGreaterThan(0)
  })

  it('空数组为 0', () => {
    expect(estimateMessages([])).toBe(0)
    expect(estimateTools([])).toBe(0)
  })
})

describe('modelContextWindow', () => {
  const providers = [{ models: [{ id: 'big', contextWindow: 1_000_000 }, { id: 'small' }] }]

  it('命中目录返回窗口', () => {
    expect(modelContextWindow('big', providers)).toBe(1_000_000)
  })

  it('未命中返回缺省 128K', () => {
    expect(modelContextWindow('unknown', providers)).toBe(128_000)
  })

  it('目录项没有 contextWindow 时返回缺省', () => {
    expect(modelContextWindow('small', providers)).toBe(128_000)
  })
})

describe('usageTokens', () => {
  it('OpenAI 命名', () => {
    expect(usageTokens({ prompt_tokens: 10, completion_tokens: 5 })).toMatchObject({ inputTokens: 10, outputTokens: 5 })
  })

  it('Anthropic 命名', () => {
    expect(usageTokens({ input_tokens: 7, output_tokens: 3 })).toMatchObject({ inputTokens: 7, outputTokens: 3 })
  })

  it('缓存命中 token', () => {
    expect(usageTokens({ prompt_cache_hit_tokens: 42 })).toMatchObject({ cacheReadTokens: 42 })
  })

  it('空 usage 返回 0', () => {
    expect(usageTokens(undefined)).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })
  })
})

describe('estimateCost', () => {
  it('已知模型按单价计算', () => {
    const cost = estimateCost('deepseek', 'deepseek-chat', { input_tokens: 1_000_000, output_tokens: 1_000_000 })
    expect(cost.total).toBeGreaterThan(0)
    expect(cost.currency).toBe('USD')
  })

  it('未知模型返回 0（不猜价格）', () => {
    const cost = estimateCost('unknown', 'unknown-model', { input_tokens: 1000, output_tokens: 1000 })
    expect(cost.total).toBe(0)
    expect(cost.inputTokens).toBe(1000)
  })

  it('空 usage 返回 0', () => {
    expect(estimateCost('deepseek', 'deepseek-chat', undefined).total).toBe(0)
  })
})