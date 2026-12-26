/**
 * 模型价格表与成本估算（P2-18）。
 *
 * 价格单位：每 1M token 的美元成本。只覆盖常见模型；未命中的模型返回
 * `priced: false`（而不是静默 0 —— 静默 0 会让「成本治理」在最贵的流量上
 * 恰好等于 0，护栏于是永远不触发）。
 *
 * `usage` 字段兼容 OpenAI（prompt_tokens/completion_tokens）、Anthropic
 * （input_tokens/output_tokens + cache_read_input_tokens）与 Ollama
 * （prompt_eval_count/eval_count）三种命名。
 *
 * ## L-4：修掉的四个错误
 *
 * 1. **缓存双重计费**。旧实现先对**全部** `inputTokens` 按原价计费，再对
 *    `cacheReadTokens` 单独计一次缓存价。而 OpenAI 的 `prompt_tokens` **包含**
 *    `cached_tokens` —— 命中缓存的 token 被收了两遍钱。
 *    现在先算 `billedInputTokens = inputTokens - cacheReadTokens - cacheWriteTokens`
 *    （仅当 `inputIncludesCacheRead`，见下），缓存部分只按缓存价计。
 * 2. **`inputTokens` 是否含缓存，取决于协议**。Anthropic 的 `input_tokens`
 *    **不含** `cache_read_input_tokens`（两者相加才是总量）；OpenAI 的
 *    `prompt_tokens` **含** `cached_tokens`。旧实现把两者当同一语义处理，
 *    于是一边双重计费、一边漏计。现在按字段名判定，可用
 *    `options.inputIncludesCacheRead` 显式覆盖。
 * 3. **缓存价缺省值方向错**。旧实现 `price.cacheRead ?? price.input * 0.1`：
 *    DeepSeek 的缓存命中价是 0.07（≈ input 的 26%），OpenAI 是 input 的
 *    **50%** —— 统一 10% 会把两家都算成「便宜得不可能」。现在每家显式标价，
 *    未标价时按家族比例兜底。
 * 4. **Bedrock 永远 $0**。Bedrock 的模型 id 形如
 *    `anthropic.claude-sonnet-4-20250514-v1:0`，而价格表的键是
 *    `claude-sonnet-4-20250514` —— `model.startsWith(name)` 恒为 false，
 *    于是 `price === undefined` → 返回全 0。现在做前缀归一
 *    （去掉 `us.`/`eu.`/`apac.`/`global.` 与 `anthropic.`，去掉 `-vN:0` 后缀）。
 */

export interface ModelPrice {
  input: number
  output: number
  /** 缓存命中输入 token 的单价。缺省 = `input * cacheReadRatio`。 */
  cacheRead?: number
  /** 缓存写入输入 token 的单价（Anthropic `cache_creation_input_tokens`）。 */
  cacheWrite?: number
  /** 未显式给 `cacheRead` 时的折扣比例。 */
  cacheReadRatio?: number
  /** 未显式给 `cacheWrite` 时的加价比例（Anthropic 缓存写入是 1.25×）。 */
  cacheWriteRatio?: number
}

/**
 * 价格表。键既支持裸模型名，也支持 `provider/model` —— 同一模型名在不同
 * 供应商下价格不同（例如 `bedrock/anthropic.claude-sonnet-4` 含 Bedrock 溢价）。
 */
const PRICES: Readonly<Record<string, ModelPrice>> = {
  // ---- DeepSeek（缓存命中 0.07，约为 input 的 26%） ----
  'deepseek-chat': { input: 0.27, output: 1.1, cacheRead: 0.07 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14 },
  'deepseek-v3': { input: 0.27, output: 1.1, cacheRead: 0.07 },
  'deepseek-v3.1': { input: 0.27, output: 1.1, cacheRead: 0.07 },
  // ---- OpenAI（缓存命中 = input 的 50%） ----
  'gpt-4o': { input: 2.5, output: 10, cacheReadRatio: 0.5 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheReadRatio: 0.5 },
  'gpt-4.1': { input: 2, output: 8, cacheReadRatio: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheReadRatio: 0.5 },
  o3: { input: 2, output: 8, cacheReadRatio: 0.5 },
  'o4-mini': { input: 1.1, output: 4.4, cacheReadRatio: 0.5 },
  // ---- Anthropic（缓存读取 0.1×，缓存写入 1.25×） ----
  'claude-3-5-sonnet-20241022': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-haiku-20241022': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  'claude-3-opus-20240229': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-4-20250514': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-opus-4-20250514': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  // Opus 4 / 4.1 同价（$15 / $75）。有了这条裸前缀，Bedrock 的
  // `anthropic.claude-opus-4-1-20250805-v1:0` 才能命中；否则它归一后是
  // `claude-opus-4-1-20250805`，既不是 `claude-opus-4-5` 的前缀，也不等于
  // 任何表内键 → 又变成 $0。
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  // ---- Gemini（缓存命中约 input 的 25%） ----
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheReadRatio: 0.25 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheReadRatio: 0.25 },
  // ---- 阿里云通义 / 月之暗面 / 智谱（无公开的缓存定价） ----
  'qwen-max': { input: 2.4, output: 9.6 },
  'qwen-plus': { input: 0.8, output: 2 },
  'qwen-turbo': { input: 0.3, output: 0.6 },
  'moonshot-v1-8k': { input: 2, output: 2 },
  'glm-4-plus': { input: 5, output: 5 },
  // 免费模型：显式标 0，与「未收录」区分开。
  'glm-4-flash': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}

/** 本地 / 自建推理（Ollama 等）不计费。 */
const FREE_PROVIDERS = new Set(['ollama', 'lmstudio', 'llamacpp', 'local', 'vllm'])

export interface CostEstimate {
  /** 上游回报的输入 token 总量（含缓存部分，若协议如此）。 */
  inputTokens: number
  /** 真正按原价计费的输入 token（已扣掉缓存读 / 写）。 */
  billedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  inputCost: number
  outputCost: number
  cacheReadCost: number
  cacheWriteCost: number
  total: number
  currency: 'USD'
  /**
   * 是否真的匹配到了价格。
   *
   * `false` 表示「这个模型不在价格表里」，调用方应当把成本标成未知而不是 0：
   * 未定价流量被记成 $0 会让成本治理在最需要它的地方失效。
   */
  priced: boolean
  /** 命中价格表时用的键（便于审计「这条到底按哪个价算的」）。 */
  priceKey?: string
  /** 定价表版本，便于日后回溯历史成本是按哪版表算的。 */
  pricingVersion: string
}

/** 定价表版本。改价格表时递增，历史成本可按此区分口径。 */
export const PRICING_VERSION = '2026-12-25.1'

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 从嵌套对象里取数字（OpenAI 的 `prompt_tokens_details.cached_tokens`）。 */
function nestedNumber(value: unknown, key: string): number {
  if (typeof value !== 'object' || value === null) return 0
  return numberOf((value as Record<string, unknown>)[key])
}

export interface UsageTokenBreakdown {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /**
   * `inputTokens` 是否**已包含**缓存读 / 写。
   *
   * - OpenAI `prompt_tokens` 含 `cached_tokens`；Responses `input_tokens` 含
   *   `input_tokens_details.cached_tokens`；Gemini 的 `promptTokenCount` 含
   *   `cachedContentTokenCount` → `true`。
   * - Anthropic `input_tokens` **不含** `cache_read_input_tokens` /
   *   `cache_creation_input_tokens` → `false`。
   * - Ollama 的 `prompt_eval_count` 无缓存概念 → `false`（不会出现缓存字段）。
   */
  inputIncludesCacheRead: boolean
}

/** 从 usage 里取输入 / 输出 / 缓存 token（兼容 OpenAI、Anthropic、Ollama）。 */
export function usageTokens(usage: Record<string, unknown> | undefined): UsageTokenBreakdown {
  const empty: UsageTokenBreakdown = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputIncludesCacheRead: true,
  }
  if (usage === undefined) return empty

  // Anthropic 的字段名是唯一能区分「含不含缓存」的信号：只有 Anthropic 会回
  // `cache_read_input_tokens` / `cache_creation_input_tokens`，且其 `input_tokens`
  // 不含这两者。
  const anthropicStyle =
    usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined
  const openaiStyle =
    usage.prompt_cache_hit_tokens !== undefined ||
    usage.cached_tokens !== undefined ||
    usage.prompt_tokens_details !== undefined ||
    usage.input_tokens_details !== undefined

  const inputTokens =
    numberOf(usage.prompt_tokens) ||
    numberOf(usage.input_tokens) ||
    numberOf(usage.inputTokens) ||
    numberOf(usage.promptTokenCount) ||
    numberOf(usage.prompt_eval_count)

  const outputTokens =
    numberOf(usage.completion_tokens) ||
    numberOf(usage.output_tokens) ||
    numberOf(usage.outputTokens) ||
    numberOf(usage.candidatesTokenCount) ||
    numberOf(usage.eval_count)

  const cacheReadTokens =
    numberOf(usage.prompt_cache_hit_tokens) ||
    numberOf(usage.cache_read_input_tokens) ||
    numberOf(usage.cacheReadInputTokens) ||
    numberOf(usage.cached_tokens) ||
    nestedNumber(usage.prompt_tokens_details, 'cached_tokens') ||
    nestedNumber(usage.input_tokens_details, 'cached_tokens') ||
    numberOf(usage.cachedContentTokenCount)

  const cacheWriteTokens =
    numberOf(usage.cache_creation_input_tokens) ||
    numberOf(usage.cacheWriteInputTokens) ||
    numberOf(usage.cache_write_tokens) ||
    numberOf(usage.cacheWriteTokens)

  // 显式声明优先（适配层最清楚自己协议的语义）。
  const explicit = usage.input_includes_cache_read
  const inputIncludesCacheRead =
    typeof explicit === 'boolean' ? explicit : anthropicStyle ? false : openaiStyle

  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, inputIncludesCacheRead }
}

/**
 * 把上游模型 id 归一价格表键。
 *
 * 覆盖三类真实 id：
 * - Bedrock：`us.anthropic.claude-sonnet-4-5-20250929-v1:0`
 *   → `anthropic.claude-sonnet-4-5-20250929` → `claude-sonnet-4-5-20250929`
 * - 带区域前缀的 Vertex：`europe-docker.pkg.dev/.../gemini-2.5-pro`（取最后一段）
 * - 带日期 / 快照后缀：`gpt-4o-2024-08-06`（前缀匹配兜底）
 */
export function normalizeModelId(model: string): string {
  let value = model.trim().toLowerCase()
  // 容器镜像 / 路径形式：只留最后一段。
  if (value.includes('/')) value = value.slice(value.lastIndexOf('/') + 1)
  // Bedrock 跨区推理前缀。
  value = value.replace(/^(us|eu|apac|sa|ca|me|af|il|mx|global)\./, '')
  // Bedrock 的厂商命名空间前缀。
  value = value.replace(/^(anthropic|amazon|meta|cohere|ai21|mistral)\./, '')
  // Bedrock 的版本后缀 `-v1:0` / `-v1`.
  value = value.replace(/-v\d+(?::\d+)?$/, '')
  return value
}

/** 价格表查找：`provider/model` → 归一模型名 → 前缀匹配。 */
function lookupPrice(
  provider: string,
  model: string,
): { price: ModelPrice; key: string } | undefined {
  const normalized = normalizeModelId(model)
  const scoped = `${provider.toLowerCase()}/${normalized}`
  const candidates = [scoped, normalized, model.toLowerCase()]
  for (const candidate of candidates) {
    const direct = PRICES[candidate]
    if (direct !== undefined) return { price: direct, key: candidate }
  }
  // 前缀匹配：`claude-sonnet-4-5-20250929` 命中 `claude-sonnet-4-5`。
  // 按长度降序，避免 `claude-3-5-haiku` 被 `claude-3-5` 之类短键抢先。
  const entries = Object.entries(PRICES).sort(([a], [b]) => b.length - a.length)
  for (const [name, price] of entries) {
    if (normalized.startsWith(name)) return { price, key: name }
  }
  return undefined
}

export interface EstimateCostOptions {
  /**
   * 覆盖「输入是否含缓存」的判定。
   *
   * 默认按 usage 字段名推断（见 `usageTokens`）；适配层若知道协议语义，
   * 应显式传入，避免推断在混合命名上出错。
   */
  inputIncludesCacheRead?: boolean
  /** 强制按免费处理（本地推理）。默认按 provider 名判定。 */
  free?: boolean
}

/** 估算一次调用的成本；未收录模型返回 `priced: false` 且各项为 0。 */
export function estimateCost(
  provider: string,
  model: string,
  usage: Record<string, unknown> | undefined,
  options: EstimateCostOptions = {},
): CostEstimate {
  const breakdown = usageTokens(usage)
  const { outputTokens, cacheReadTokens, cacheWriteTokens } = breakdown
  const inputIncludesCacheRead = options.inputIncludesCacheRead ?? breakdown.inputIncludesCacheRead

  const isFree = options.free ?? FREE_PROVIDERS.has(provider.toLowerCase())

  // L-4①：OpenAI 系协议下 input 已含缓存，必须先扣掉再按原价计费，
  // 否则缓存命中的 token 被收两遍钱。
  const billedInputTokens = inputIncludesCacheRead
    ? Math.max(0, breakdown.inputTokens - cacheReadTokens - cacheWriteTokens)
    : breakdown.inputTokens

  const base: CostEstimate = {
    inputTokens: breakdown.inputTokens,
    billedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    total: 0,
    currency: 'USD',
    priced: false,
    pricingVersion: PRICING_VERSION,
  }

  if (isFree) return { ...base, priced: true, priceKey: 'free' }

  const found = lookupPrice(provider, model)
  if (found === undefined) {
    // 未定价 ≠ 免费。返回 priced:false，让上层把「未知成本」与「零成本」分开。
    return base
  }
  const { price, key } = found

  const cacheReadUnit = price.cacheRead ?? price.input * (price.cacheReadRatio ?? 0)
  const cacheWriteUnit = price.cacheWrite ?? price.input * (price.cacheWriteRatio ?? 0)

  const inputCost = (billedInputTokens / 1_000_000) * price.input
  const outputCost = (outputTokens / 1_000_000) * price.output
  const cacheReadCost = (cacheReadTokens / 1_000_000) * cacheReadUnit
  const cacheWriteCost = (cacheWriteTokens / 1_000_000) * cacheWriteUnit
  const total = inputCost + outputCost + cacheReadCost + cacheWriteCost

  return {
    ...base,
    inputCost: round(inputCost),
    outputCost: round(outputCost),
    cacheReadCost: round(cacheReadCost),
    cacheWriteCost: round(cacheWriteCost),
    total: round(total),
    priced: true,
    priceKey: key,
  }
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/** 价格表条目数（测试 / 诊断用）。 */
export function priceCount(): number {
  return Object.keys(PRICES).length
}