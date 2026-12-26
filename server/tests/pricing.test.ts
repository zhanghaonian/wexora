/**
 * L-4：成本估算回归测试。
 *
 * 每一条都对应旧实现里一个**已实测**的错误，不是「顺便覆盖一下」：
 *
 * - 缓存双重计费：OpenAI 的 `prompt_tokens` 含 `cached_tokens`，旧实现先按
 *   原价算全部 input，再对 cacheRead 计一次 → 命中缓存的 token 被收两遍钱。
 * - 缓存价缺省 0.1×：DeepSeek 应为 0.07（0.26×），OpenAI 应为 0.5× ——
 *   统一 10% 让两家都错。
 * - Bedrock 恒 $0：`anthropic.claude-sonnet-4-...-v1:0` 的前缀让
 *   `model.startsWith(name)` 恒 false。
 * - 未定价静默 0：未知模型与免费模型必须能区分。
 */
import { describe, expect, it } from 'vitest'

import {
  PRICING_VERSION,
  estimateCost,
  normalizeModelId,
  priceCount,
  usageTokens,
} from '../src/llm/pricing.js'

const MILLION = 1_000_000

describe('usageTokens：三种上游命名', () => {
  it('OpenAI：prompt_tokens / completion_tokens / cached_tokens', () => {
    const result = usageTokens({
      prompt_tokens: 1_000,
      completion_tokens: 200,
      prompt_tokens_details: { cached_tokens: 400 },
    })
    expect(result.inputTokens).toBe(1_000)
    expect(result.outputTokens).toBe(200)
    expect(result.cacheReadTokens).toBe(400)
    expect(result.cacheWriteTokens).toBe(0)
    // OpenAI 的 prompt_tokens 含 cached_tokens。
    expect(result.inputIncludesCacheRead).toBe(true)
  })

  it('Anthropic：input_tokens 不含 cache_read_input_tokens', () => {
    const result = usageTokens({
      input_tokens: 1_000,
      output_tokens: 200,
      cache_read_input_tokens: 5_000,
      cache_creation_input_tokens: 300,
    })
    expect(result.inputTokens).toBe(1_000)
    expect(result.cacheReadTokens).toBe(5_000)
    expect(result.cacheWriteTokens).toBe(300)
    // Anthropic 的 input_tokens 不含缓存部分 —— 这是与 OpenAI 的关键差异。
    expect(result.inputIncludesCacheRead).toBe(false)
  })

  it('Ollama：prompt_eval_count / eval_count', () => {
    const result = usageTokens({ prompt_eval_count: 512, eval_count: 64 })
    expect(result.inputTokens).toBe(512)
    expect(result.outputTokens).toBe(64)
    expect(result.cacheReadTokens).toBe(0)
  })

  it('Responses：input_tokens_details.cached_tokens 被识别为缓存命中', () => {
    const result = usageTokens({
      input_tokens: 2_000,
      output_tokens: 100,
      input_tokens_details: { cached_tokens: 1_500 },
    })
    expect(result.cacheReadTokens).toBe(1_500)
    expect(result.inputIncludesCacheRead).toBe(true)
  })

  it('Gemini：cachedContentTokenCount', () => {
    const result = usageTokens({
      promptTokenCount: 1_000,
      candidatesTokenCount: 50,
      cachedContentTokenCount: 800,
    })
    expect(result.inputTokens).toBe(1_000)
    expect(result.outputTokens).toBe(50)
    expect(result.cacheReadTokens).toBe(800)
  })

  it('显式 input_includes_cache_read 覆盖字段名推断', () => {
    const result = usageTokens({
      input_tokens: 1_000,
      cache_read_input_tokens: 400,
      input_includes_cache_read: true,
    })
    expect(result.inputIncludesCacheRead).toBe(true)
  })

  it('空 usage 不抛异常且全为 0', () => {
    const empty = usageTokens(undefined)
    expect(empty.inputTokens).toBe(0)
    expect(empty.outputTokens).toBe(0)
    expect(empty.cacheReadTokens).toBe(0)
    expect(empty.cacheWriteTokens).toBe(0)
    expect(usageTokens({}).inputTokens).toBe(0)
  })
})

describe('estimateCost：L-4 的四个错误', () => {
  it('① OpenAI 缓存命中不再双重计费', () => {
    // 1M prompt，其中 500K 命中缓存。
    // 正确：500K 按原价 2.5 + 500K 按缓存价 1.25 = 1.25 + 0.625 = 1.875
    // 旧实现：1M 按原价 2.5 + 500K 按 0.1× 缓存价 0.125 = 2.625（多收 0.75）
    const cost = estimateCost('openai', 'gpt-4o', {
      prompt_tokens: MILLION,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 500_000 },
    })
    expect(cost.billedInputTokens).toBe(500_000)
    expect(cost.inputCost).toBeCloseTo(1.25, 6)
    expect(cost.cacheReadCost).toBeCloseTo(0.625, 6)
    expect(cost.total).toBeCloseTo(1.875, 6)
  })

  it('① Anthropic 缓存读不计原价、只计缓存价', () => {
    // input_tokens=1M（不含缓存），cache_read=1M
    // 正确：1M 原价 3 + 1M 缓存读 0.3 = 3.3
    const cost = estimateCost('anthropic', 'claude-sonnet-4-5', {
      input_tokens: MILLION,
      output_tokens: 0,
      cache_read_input_tokens: MILLION,
    })
    expect(cost.billedInputTokens).toBe(MILLION)
    expect(cost.inputCost).toBeCloseTo(3, 6)
    expect(cost.cacheReadCost).toBeCloseTo(0.3, 6)
    expect(cost.total).toBeCloseTo(3.3, 6)
  })

  it('① Anthropic 缓存写按 1.25× 计费', () => {
    const cost = estimateCost('anthropic', 'claude-sonnet-4-5', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: MILLION,
    })
    expect(cost.cacheWriteCost).toBeCloseTo(3.75, 6)
    expect(cost.total).toBeCloseTo(3.75, 6)
  })

  it('② DeepSeek 缓存价是 0.07 而不是 input 的 10%', () => {
    const cost = estimateCost('deepseek', 'deepseek-chat', {
      prompt_tokens: 0,
      completion_tokens: 0,
      prompt_cache_hit_tokens: MILLION,
    })
    expect(cost.cacheReadCost).toBeCloseTo(0.07, 6)
    // 旧实现的 10% 会给出 0.027 —— 差 2.6 倍。
    expect(cost.cacheReadCost).not.toBeCloseTo(0.027, 6)
  })

  it('② OpenAI 缓存价是 input 的 50% 而不是 10%', () => {
    const cost = estimateCost('openai', 'gpt-4o', {
      prompt_tokens: 0,
      completion_tokens: 0,
      cached_tokens: MILLION,
    })
    expect(cost.cacheReadCost).toBeCloseTo(1.25, 6)
    expect(cost.cacheReadCost).not.toBeCloseTo(0.25, 6)
  })

  it('③ Bedrock 模型不再恒为 $0', () => {
    for (const model of [
      'anthropic.claude-sonnet-4-20250514-v1:0',
      'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'anthropic.claude-opus-4-1-20250805-v1:0',
    ]) {
      const cost = estimateCost('bedrock', model, {
        input_tokens: MILLION,
        output_tokens: MILLION,
      })
      expect(cost.priced, `${model} 应命中价格表`).toBe(true)
      expect(cost.total, `${model} 不应为 $0`).toBeGreaterThan(0)
    }
  })

  it('③ 跨区前缀与容器镜像路径都能归一', () => {
    expect(normalizeModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0')).toBe(
      'claude-sonnet-4-5-20250929',
    )
    expect(normalizeModelId('anthropic.claude-opus-4-20250514-v1:0')).toBe('claude-opus-4-20250514')
    expect(normalizeModelId('registry.local/team/gemini-2.5-pro')).toBe('gemini-2.5-pro')
  })

  it('④ 未定价模型返回 priced:false 而不是静默 0', () => {
    const unknown = estimateCost('openai', 'some-brand-new-model-2099', {
      prompt_tokens: MILLION,
      completion_tokens: MILLION,
    })
    expect(unknown.priced).toBe(false)
    expect(unknown.total).toBe(0)
    expect(unknown.priceKey).toBeUndefined()

    const known = estimateCost('openai', 'gpt-4o', { prompt_tokens: MILLION, completion_tokens: 0 })
    expect(known.priced).toBe(true)
    expect(known.priceKey).toBe('gpt-4o')
  })

  it('④ 免费模型与未定价模型可区分', () => {
    const local = estimateCost('ollama', 'llama3.1:70b', {
      prompt_eval_count: MILLION,
      eval_count: MILLION,
    })
    expect(local.priced).toBe(true)
    expect(local.priceKey).toBe('free')
    expect(local.total).toBe(0)
  })

  it('显式 free 覆盖 provider 判定', () => {
    const cost = estimateCost('openai', 'gpt-4o', { prompt_tokens: MILLION }, { free: true })
    expect(cost.priced).toBe(true)
    expect(cost.total).toBe(0)
  })

  it('每条命中都带定价版本，便于回溯历史成本口径', () => {
    const cost = estimateCost('openai', 'gpt-4o', { prompt_tokens: 1 })
    expect(cost.pricingVersion).toBe(PRICING_VERSION)
  })

  it('负数 / NaN / 字符串 token 不会污染成本', () => {
    const cost = estimateCost('openai', 'gpt-4o', {
      prompt_tokens: -100,
      completion_tokens: Number.NaN,
      cached_tokens: '500' as unknown as number,
    })
    expect(cost.total).toBe(0)
    expect(Number.isFinite(cost.total)).toBe(true)
  })

  it('价格表非空且含带 provider 前缀的能力', () => {
    expect(priceCount()).toBeGreaterThan(20)
    expect(estimateCost('deepseek', 'deepseek-v3', { prompt_tokens: MILLION }).priced).toBe(true)
  })
})