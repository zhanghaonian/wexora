/**
 * 上下文预算（P1-1）。
 *
 * 目标：让「上下文用了多少 / 还剩多少 / 下一步会更贵」变成可计算、可展示、
 * 可操作的量，而不是按字符拍一个固定阈值。
 *
 * 估算口径：
 *   - CJK 字符按 1 token/字（中文普遍 1~1.5 token/字，取保守值）；
 *   - 其余字符按 4 字符/token（英文 / 代码 / JSON 的常见比例）；
 *   - 工具 schema 按 `JSON.stringify` 后的长度估算。
 *
 * 这是**估算**，不是 tokenizer 精确值；`estimated: true` 会跟着结果一起
 * 返回，UI 必须显示「含估算」。等模型侧回传 `usage.prompt_tokens` 后，
 * 可以用真实值校准（本模块保留 `calibrate` 入口）。
 */

export interface LlmMessageLike {
  role: string
  content: string
  tool_calls?: Array<{ function: { arguments: string } }>
}

export interface ToolLike {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type ContextKind = 'system' | 'tools' | 'history' | 'user' | 'memory'

export interface ContextBreakdown {
  kind: ContextKind
  tokens: number
}

export interface ContextUsage {
  /** 下一次请求要带给模型的内容总量（估算）。 */
  usedTokens: number
  /** 模型上下文窗口。 */
  window: number
  /** 自动压缩线（默认 window × 0.8）。 */
  compactAt: number
  /** 是否为估算值。 */
  estimated: boolean
  /** 分项构成，按从大到小排序。 */
  breakdown: ContextBreakdown[]
  /** 计算时用的模型 id。 */
  model: string
}

const CJK = /[　-鿿豈-﫿가-힯]/g

/** 估算一段文本的 token 数。 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  const cjk = (text.match(CJK) ?? []).length
  const rest = text.length - cjk
  return Math.ceil(cjk + rest / 4)
}

/** 估算一条 LlmMessage（含 tool_calls 的入参）。 */
export function estimateMessage(message: LlmMessageLike): number {
  // P1-17：之前把「参数长度之和」这个数字再 JSON.stringify 一次，50KB 的
  // write_file 入参只算 ~1 token，压缩永远不触发。现在逐条估算参数字符串。
  const args = (message.tool_calls ?? []).reduce(
    (sum, call) => sum + estimateTokens(call.function.arguments),
    0,
  )
  return estimateTokens(message.content) + args
}

/** 估算一组消息。 */
export function estimateMessages(messages: readonly LlmMessageLike[]): number {
  let total = 0
  for (const message of messages) total += estimateMessage(message)
  return total
}

/** 估算工具清单（名称 + 描述 + schema）。 */
export function estimateTools(tools: readonly ToolLike[]): number {
  let total = 0
  for (const tool of tools) {
    total += estimateTokens(`${tool.name}\n${tool.description}\n${JSON.stringify(tool.inputSchema)}`)
  }
  return total
}

/** 模型上下文窗口；未登记的模型按 128K 处理。 */
export function modelContextWindow(model: string, providers: ReadonlyArray<{ models: ReadonlyArray<{ id: string; contextWindow?: number }> }>): number {
  for (const provider of providers) {
    const found = provider.models.find((item) => item.id === model)
    if (found?.contextWindow !== undefined && found.contextWindow > 0) return found.contextWindow
  }
  return 128_000
}

export interface BuildContextUsageInput {
  system: string
  history: readonly LlmMessageLike[]
  userText: string
  tools: readonly ToolLike[]
  model: string
  window: number
  /** X-9：已包含在 system 内的记忆提示文本，拆出为独立 memory 分项（不重复计入总量）。 */
  memory?: string
  /** 自动压缩线比例；默认 0.8。 */
  compactRatio?: number
}

/** 组装一次请求的上下文用量。 */
export function buildContextUsage(input: BuildContextUsageInput): ContextUsage {
  const totalSystemTokens = estimateTokens(input.system)
  const memoryTokens = input.memory !== undefined ? Math.min(totalSystemTokens, estimateTokens(input.memory)) : 0
  const systemTokens = totalSystemTokens - memoryTokens
  const toolsTokens = estimateTools(input.tools)
  const historyTokens = estimateMessages(input.history)
  const userTokens = estimateTokens(input.userText)
  const usedTokens = systemTokens + memoryTokens + toolsTokens + historyTokens + userTokens
  const ratio = input.compactRatio ?? 0.8
  const compactAt = Math.max(1_000, Math.floor(input.window * ratio))
  const breakdown: ContextBreakdown[] = ([
    { kind: 'system', tokens: systemTokens },
    ...(input.memory !== undefined ? [{ kind: 'memory' as const, tokens: memoryTokens }] : []),
    { kind: 'tools', tokens: toolsTokens },
    { kind: 'history', tokens: historyTokens },
    { kind: 'user', tokens: userTokens },
  ] as ContextBreakdown[]).sort((a, b) => b.tokens - a.tokens)
  return {
    usedTokens,
    window: input.window,
    compactAt,
    estimated: true,
    breakdown,
    model: input.model,
  }
}

/** 占用比例（0~1）；上限未知时返回 undefined。 */
export function occupancy(usage: ContextUsage | undefined): number | undefined {
  if (usage === undefined || usage.window <= 0) return undefined
  return Math.min(1, usage.usedTokens / usage.window)
}

/**
 * 三档状态（对齐 FastPlan 的上下文圆环规范）：
 *   - normal：占用 < 50% 且用量 < 200K；
 *   - warn：占用 ≥ 50% 或用量 ≥ 200K；
 *   - critical：占用 ≥ 80% 或用量 ≥ 500K。
 */
export type ContextLevel = 'normal' | 'warn' | 'critical'

export function contextLevel(usage: ContextUsage | undefined): ContextLevel {
  if (usage === undefined) return 'normal'
  const ratio = occupancy(usage) ?? 0
  if (ratio >= 0.8 || usage.usedTokens >= 500_000) return 'critical'
  if (ratio >= 0.5 || usage.usedTokens >= 200_000) return 'warn'
  return 'normal'
}
