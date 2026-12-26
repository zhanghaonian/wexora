/**
 * Token / 成本用量聚合（P9-01）。
 *
 * 每次 LLM 返回 usage 时记一条；按会话 / 模型 / provider / **用途** 聚合。
 *
 * ## L-9：为什么要有 `purpose`
 *
 * 旧实现只有 `recordUsage({sessionId, provider, model, usage})`，唯一调用点是
 * `sessions.ts` 的 chat 路径。于是下面这些**真实发生且真实计费**的调用从不落账：
 *
 * - 会话标题生成（每个新会话一次）
 * - workflow 的 `llm` 节点
 * - MCP sampling 回调
 * - Agent 预设评测（preset eval runner）
 * - 模型对比（modelCompare）
 *
 * 结果是「成本治理」只能看到主对话：标题生成烧掉的钱、评测烧掉的钱在报表里
 * 恒为 0，而它们往往占小团队账单的相当一部分。现在统一走
 * `recordLlmCall({ purpose, ... })`，`usageSummary` 可按用途切片。
 *
 * ## 落盘
 *
 * 旧实现每次调用都 `safeAtomicWriteFileSync` 全量重写整个 jsonl（上限 2 万条
 * ≈ 数 MB）。一次对话几十次调用就是几十次全量重写。现在热路径改为
 * `appendFileSync`（O(1)），只在记录数超过上限时做一次压缩重写。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { estimateCost, type CostEstimate } from '../llm/pricing.js'

/** 调用用途。决定「这笔钱是为谁花的」。 */
export type UsagePurpose = 'chat' | 'title' | 'session-title' | 'workflow' | 'sampling' | 'eval' | 'compare' | 'subagent'

export const USAGE_PURPOSES: readonly UsagePurpose[] = [
  'chat',
  'title',
  'session-title',
  'workflow',
  'sampling',
  'eval',
  'compare',
  'subagent',
]

export interface UsageRecord {
  id: string
  sessionId: string
  provider: string
  model: string
  inputTokens: number
  /** L-4：按原价计费的输入 token（已扣掉缓存读 / 写）。 */
  billedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  inputCost: number
  outputCost: number
  cacheReadCost: number
  cacheWriteCost: number
  total: number
  /** 是否命中价格表。false = 成本未知（不是 0）。 */
  priced: boolean
  pricingVersion: string
  /** L-9：这次调用是为什么。 */
  purpose: UsagePurpose
  /** 关联的目标 / bot / 预设，便于按业务维度切片。 */
  goalId?: string
  botId?: string
  agentPreset?: string
  /** X-6：本步归因的工具名 / 回合 / 步号。 */
  tool?: string
  turn?: number
  step?: number
  /** 本次调用耗时（毫秒），便于把「贵」和「慢」分开看。 */
  durationMs?: number
  /** 上游是否成功返回。失败也计费（重试前的那次），所以必须留痕。 */
  ok?: boolean
  at: number
}

const FILE = path.join(ensureDataDir(), 'usage.jsonl')
const MAX_RECORDS = 20_000

let records: UsageRecord[] = load()

function load(): UsageRecord[] {
  try {
    const text = fs.readFileSync(FILE, 'utf8')
    return text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as UsageRecord)
      .slice(-MAX_RECORDS)
  } catch {
    return []
  }
}

/** 全量重写（只在需要压缩保留窗口时用）。 */
function rewrite(): void {
  safeAtomicWriteFileSync(FILE, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'usage')
}

export interface RecordLlmCallInput {
  purpose: UsagePurpose
  provider: string
  model: string
  usage: Record<string, unknown> | undefined
  /** 主对话才有；标题生成 / 评测等旁路可以没有。 */
  sessionId?: string
  goalId?: string
  botId?: string
  agentPreset?: string
  tool?: string
  turn?: number
  step?: number
  durationMs?: number
  ok?: boolean
  /** 覆盖「输入是否含缓存」判定（适配层最清楚协议语义）。 */
  inputIncludesCacheRead?: boolean
}

/**
 * 记一次 LLM 调用。
 *
 * 失败调用也要记（重试前的那次照样计费），所以 `ok:false` 是合法输入。
 */
export function recordLlmCall(input: RecordLlmCallInput): UsageRecord {
  const cost: CostEstimate = estimateCost(input.provider, input.model, input.usage, {
    ...(input.inputIncludesCacheRead === undefined ? {} : { inputIncludesCacheRead: input.inputIncludesCacheRead }),
  })
  const record: UsageRecord = {
    id: `use-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    sessionId: input.sessionId ?? '',
    provider: input.provider,
    model: input.model,
    inputTokens: cost.inputTokens,
    billedInputTokens: cost.billedInputTokens,
    outputTokens: cost.outputTokens,
    cacheReadTokens: cost.cacheReadTokens,
    cacheWriteTokens: cost.cacheWriteTokens,
    inputCost: cost.inputCost,
    outputCost: cost.outputCost,
    cacheReadCost: cost.cacheReadCost,
    cacheWriteCost: cost.cacheWriteCost,
    total: cost.total,
    priced: cost.priced,
    pricingVersion: cost.pricingVersion,
    purpose: input.purpose,
    ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
    ...(input.botId === undefined ? {} : { botId: input.botId }),
    ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
    ...(input.tool === undefined ? {} : { tool: input.tool }),
    ...(input.turn === undefined ? {} : { turn: input.turn }),
    ...(input.step === undefined ? {} : { step: input.step }),
    ...(input.durationMs === undefined ? {} : { durationMs: Math.round(input.durationMs) }),
    ...(input.ok === undefined ? {} : { ok: input.ok }),
    at: Date.now(),
  }
  records.push(record)
  // 热路径 O(1)：只有超出保留窗口时才全量重写。
  if (records.length > MAX_RECORDS) {
    records = records.slice(-MAX_RECORDS)
    rewrite()
  } else {
    try {
      fs.appendFileSync(FILE, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // 落盘失败不能影响对话：内存里已有这条，下次 rewrite 会补上。
    }
  }
  return record
}

/**
 * 兼容旧调用点（只用于 chat 主路径）。
 *
 * 新代码请直接用 `recordLlmCall` 并显式给 `purpose`。
 */
export function recordUsage(input: {
  sessionId: string
  provider: string
  model: string
  usage: Record<string, unknown> | undefined
  tool?: string
  turn?: number
  step?: number
}): UsageRecord {
  return recordLlmCall({ purpose: 'chat', ...input })
}

export function listUsage(options: {
  sessionId?: string
  purpose?: UsagePurpose
  limit?: number
} = {}): { records: UsageRecord[] } {
  const limit = Math.max(1, Math.min(5_000, options.limit ?? 200))
  const filtered = records.filter(
    (record) =>
      (options.sessionId === undefined || record.sessionId === options.sessionId) &&
      (options.purpose === undefined || record.purpose === options.purpose),
  )
  return { records: filtered.slice(-limit).reverse() }
}

export interface UsageSummaryOptions {
  sessionId?: string
  botId?: string
  purpose?: UsagePurpose
  model?: string
  /** 毫秒时间戳，闭区间。 */
  since?: number
  until?: number
}

export interface UsageSummary {
  totalInputTokens: number
  /** L-4：按原价计费的输入（已扣缓存）。 */
  totalBilledInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens: number
  totalCacheWriteTokens: number
  totalCost: number
  calls: number
  /** 成本未知（未定价）的调用次数。必须能看见，否则「总成本」是假的。 */
  unpricedCalls: number
  byModel: Array<{
    provider: string
    model: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    cost: number
    calls: number
    unpricedCalls: number
  }>
  bySession: Array<{ sessionId: string; cost: number; calls: number }>
  byBot: Array<{ botId: string; cost: number; calls: number }>
  byPurpose: Array<{ purpose: UsagePurpose; cost: number; calls: number; unpricedCalls: number }>
}

function matches(record: UsageRecord, options: UsageSummaryOptions): boolean {
  if (options.sessionId !== undefined && record.sessionId !== options.sessionId) return false
  if (options.botId !== undefined && record.botId !== options.botId) return false
  if (options.purpose !== undefined && record.purpose !== options.purpose) return false
  if (options.model !== undefined && record.model !== options.model) return false
  if (options.since !== undefined && record.at < options.since) return false
  if (options.until !== undefined && record.at > options.until) return false
  return true
}

/**
 * 用量汇总。
 *
 * 所有维度都可按 `options` 切片；`unpricedCalls` 单独列出，避免「总成本」
 * 把未定价流量当成免费流量。
 */
export function usageSummary(options: UsageSummaryOptions = {}): UsageSummary {
  const byModel = new Map<string, UsageSummary['byModel'][number]>()
  const bySession = new Map<string, { sessionId: string; cost: number; calls: number }>()
  const byBot = new Map<string, { botId: string; cost: number; calls: number }>()
  const byPurpose = new Map<string, { purpose: UsagePurpose; cost: number; calls: number; unpricedCalls: number }>()

  let totalInputTokens = 0
  let totalBilledInputTokens = 0
  let totalOutputTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheWriteTokens = 0
  let totalCost = 0
  let calls = 0
  let unpricedCalls = 0

  for (const record of records) {
    if (!matches(record, options)) continue
    calls += 1
    if (!record.priced) unpricedCalls += 1
    totalInputTokens += record.inputTokens
    totalBilledInputTokens += record.billedInputTokens ?? 0
    totalOutputTokens += record.outputTokens
    totalCacheReadTokens += record.cacheReadTokens ?? 0
    totalCacheWriteTokens += record.cacheWriteTokens ?? 0
    totalCost += record.total

    const modelKey = `${record.provider}/${record.model}`
    const model =
      byModel.get(modelKey) ??
      ({
        provider: record.provider,
        model: record.model,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
        calls: 0,
        unpricedCalls: 0,
      } satisfies UsageSummary['byModel'][number])
    model.inputTokens += record.inputTokens
    model.outputTokens += record.outputTokens
    model.cacheReadTokens += record.cacheReadTokens ?? 0
    model.cacheWriteTokens += record.cacheWriteTokens ?? 0
    model.cost += record.total
    model.calls += 1
    if (!record.priced) model.unpricedCalls += 1
    byModel.set(modelKey, model)

    if (record.sessionId.length > 0) {
      const session = bySession.get(record.sessionId) ?? { sessionId: record.sessionId, cost: 0, calls: 0 }
      session.cost += record.total
      session.calls += 1
      bySession.set(record.sessionId, session)
    }
    if (record.botId !== undefined) {
      const bot = byBot.get(record.botId) ?? { botId: record.botId, cost: 0, calls: 0 }
      bot.cost += record.total
      bot.calls += 1
      byBot.set(record.botId, bot)
    }
    const purpose = byPurpose.get(record.purpose) ?? {
      purpose: record.purpose,
      cost: 0,
      calls: 0,
      unpricedCalls: 0,
    }
    purpose.cost += record.total
    purpose.calls += 1
    if (!record.priced) purpose.unpricedCalls += 1
    byPurpose.set(record.purpose, purpose)
  }

  return {
    totalInputTokens,
    totalBilledInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    totalCost: Math.round(totalCost * 1e6) / 1e6,
    calls,
    unpricedCalls,
    byModel: [...byModel.values()].sort((a, b) => b.cost - a.cost),
    bySession: [...bySession.values()].sort((a, b) => b.cost - a.cost),
    byBot: [...byBot.values()].sort((a, b) => b.cost - a.cost),
    byPurpose: [...byPurpose.values()].sort((a, b) => b.cost - a.cost),
  }
}

/** 当前保留的记录数（诊断用）。 */
export function usageRecordCount(): number {
  return records.length
}