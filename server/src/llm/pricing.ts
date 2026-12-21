/**
 * 模型价格表与成本估算（P2-18）。
 *
 * 价格单位：每 1M token 的美元成本。只覆盖常见模型；未命中的模型返回 0，
 * 不猜价格。`usage` 字段兼容 OpenAI（prompt_tokens/completion_tokens）与
 * Anthropic（input_tokens/output_tokens）两种命名。
 */
export interface ModelPrice {
  input: number
  output: number
  /** 缓存命中输入 token 的折扣价（可选）。 */
  cacheRead?: number
}

const PRICES: Readonly<Record<string, ModelPrice>> = {
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'deepseek-v3': { input: 0.27, output: 1.1 },
  'deepseek-v3.1': { input: 0.27, output: 1.1 },
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'o3': { input: 2, output: 8 },
  'o4-mini': { input: 1.1, output: 4.4 },
  'claude-3-5-sonnet-20241022': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-3-5-haiku-20241022': { input: 0.8, output: 4, cacheRead: 0.08 },
  'claude-3-opus-20240229': { input: 15, output: 75, cacheRead: 1.5 },
  'claude-sonnet-4-20250514': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-opus-4-20250514': { input: 15, output: 75, cacheRead: 1.5 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5 },
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'qwen-max': { input: 2.4, output: 9.6 },
  'qwen-plus': { input: 0.8, output: 2 },
  'qwen-turbo': { input: 0.3, output: 0.6 },
  'moonshot-v1-8k': { input: 2, output: 2 },
  'glm-4-plus': { input: 5, output: 5 },
  'glm-4-flash': { input: 0, output: 0 },
}

export interface CostEstimate {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  inputCost: number
  outputCost: number
  cacheReadCost: number
  total: number
  currency: 'USD'
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** 从 usage 里取输入 / 输出 / 缓存 token（兼容 OpenAI 与 Anthropic）。 */
export function usageTokens(usage: Record<string, unknown> | undefined): {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
} {
  if (usage === undefined) return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
  const inputTokens =
    numberOf(usage.prompt_tokens) ||
    numberOf(usage.input_tokens) ||
    numberOf(usage.inputTokens)
  const outputTokens =
    numberOf(usage.completion_tokens) ||
    numberOf(usage.output_tokens) ||
    numberOf(usage.outputTokens)
  const cacheReadTokens =
    numberOf(usage.prompt_cache_hit_tokens) ||
    numberOf(usage.cache_read_input_tokens) ||
    numberOf(usage.cacheReadInputTokens)
  return { inputTokens, outputTokens, cacheReadTokens }
}

/** 估算一次调用的成本；未收录模型返回 0。 */
export function estimateCost(
  provider: string,
  model: string,
  usage: Record<string, unknown> | undefined,
): CostEstimate {
  const { inputTokens, outputTokens, cacheReadTokens } = usageTokens(usage)
  const key = `${provider}/${model}`.toLowerCase()
  const price =
    PRICES[key] ??
    PRICES[model.toLowerCase()] ??
    // 兼容带日期后缀的 Anthropic 模型名
    Object.entries(PRICES).find(([name]) => model.toLowerCase().startsWith(name))?.[1]
  if (price === undefined) {
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      total: 0,
      currency: 'USD',
    }
  }
  const inputCost = (inputTokens / 1_000_000) * price.input
  const outputCost = (outputTokens / 1_000_000) * price.output
  const cacheReadCost = (cacheReadTokens / 1_000_000) * (price.cacheRead ?? price.input * 0.1)
  const total = inputCost + outputCost + cacheReadCost
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    inputCost: Math.round(inputCost * 1e6) / 1e6,
    outputCost: Math.round(outputCost * 1e6) / 1e6,
    cacheReadCost: Math.round(cacheReadCost * 1e6) / 1e6,
    total: Math.round(total * 1e6) / 1e6,
    currency: 'USD',
  }
}
