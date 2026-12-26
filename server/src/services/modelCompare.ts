/**
 * 模型对比 / A/B（P9-06，L-10 升级为可排序的「质量–成本矩阵」）。
 *
 * - 多模型并行（上限 6），单路独立超时与 catch，互不干阻塞；
 * - 支持 `repeats`（默认 3）重复采样，返回 `scoreMean` / `scoreStd` / `costMean`；
 * - `judge` 支持 `expect`（子串 / `/regex/`，返回匹配位置与命中数）与 `llm` 裁判
 *   （裁判自身消耗计入 `judgeCostUsd` 并累加进总成本）；
 * - 返回 `ttftMs` / `usage` / `cost` / `score` / `costPerPoint` 供前端五列展示与排序。
 */
import { estimateCost } from '../llm/pricing.js'

export interface CompareModelRef {
  provider: string
  model: string
}

export interface CompareUsageSummary {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  [key: string]: number
}

export interface CompareResult {
  provider: string
  model: string
  text: string
  /** 模型 lane 总耗时（含 repeats）。 */
  durationMs: number
  /** 兼容旧字段：平均每次调用总 token（四舍五入）。 */
  tokens?: number
  ttftMs?: number
  usage?: CompareUsageSummary
  /** 所有有效调用（含裁判）累计成本 USD。 */
  cost: number
  /** 单次调用的平均成本 USD。 */
  costMean?: number
  /** 单次分数均值（0..1），兼容前端直接读 `score`。 */
  score?: number
  scoreMean?: number
  scoreStd?: number
  costPerPoint?: number
  /** expect 模式的可解释明细：匹配起点列表与命中次数。 */
  expectPositions?: number[]
  expectCount?: number
  /** llm 裁判给出的理由（取第一次）。 */
  judgeReason?: string
  /** LLM 裁判自身的成本（已计入 cost，单列供 UI 标注）。 */
  judgeCostUsd?: number
  failedRepeats?: number
  repeats?: number
  error?: string
}

export interface ModelCompareJudgeOptions {
  mode: 'expect' | 'llm'
  rubric?: string
  /** llm 裁判使用的便宜模型；缺省用第一个对比模型或 input.judgeModel。 */
  judgeModel?: CompareModelRef
}

export interface ModelCompareRunnerReply {
  text: string
  tokens?: number
  usage?: Record<string, unknown>
  cost?: number
  ttftMs?: number
}

/** expect 打分 + 可解释命中位置（纯函数，供 modelCompare / 测试复用）。 */
export function scoreExpectDetail(text: string, expect?: string): { score: number; positions: number[]; count: number } {
  if (expect === undefined || expect.trim().length === 0) {
    return { score: text.trim().length > 0 ? 1 : 0, positions: [], count: 0 }
  }
  if (expect.startsWith('/') && expect.lastIndexOf('/') > 0) {
    const last = expect.lastIndexOf('/')
    try {
      const flags = expect.slice(last + 1)
      const re = new RegExp(expect.slice(1, last), flags.includes('g') ? flags : `${flags}g`)
      const positions: number[] = []
      for (const m of text.matchAll(re)) {
        if (m.index !== undefined) positions.push(m.index)
        if (positions.length >= 50) break
      }
      return { score: positions.length > 0 ? 1 : 0, positions, count: positions.length }
    } catch {
      return { score: 0, positions: [], count: 0 }
    }
  }
  const positions: number[] = []
  let from = 0
  while (positions.length < 50) {
    const idx = text.indexOf(expect, from)
    if (idx < 0) break
    positions.push(idx)
    from = idx + Math.max(1, expect.length)
  }
  return { score: positions.length > 0 ? 1 : 0, positions, count: positions.length }
}

/** 解析 LLM 裁判输出里的 0..1 分数与理由（容错 ```json 围栏与裸文本）。 */
export function parseJudgeReply(raw: string): { score: number; reason: string } {
  const cleaned = raw.replace(/```(?:json)?/gi, '').trim()
  try {
    const match = cleaned.match(/\{[\s\S]*\}/)
    if (match !== null) {
      const parsed = JSON.parse(match[0]) as { score?: unknown; reason?: unknown }
      const n = Number(parsed.score)
      if (Number.isFinite(n)) {
        return { score: Math.max(0, Math.min(1, n)), reason: typeof parsed.reason === 'string' ? parsed.reason : '' }
      }
    }
  } catch {
    /* 走数值兜底 */
  }
  const num = cleaned.match(/(?:score\s*[:=]\s*)?(0(?:\.\d+)?|1(?:\.0+)?|0?\.\d+)/i)
  if (num !== null) return { score: Math.max(0, Math.min(1, Number(num[1]))), reason: cleaned.slice(0, 200) }
  return { score: 0, reason: cleaned.slice(0, 200) }
}

function estimateTokensRough(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

function resolveCallCost(provider: string, model: string, prompt: string, reply: ModelCompareRunnerReply): number {
  if (typeof reply.cost === 'number' && Number.isFinite(reply.cost) && reply.cost >= 0) return reply.cost
  if (reply.usage !== undefined) {
    const fromUsage = estimateCost(provider, model, reply.usage).total
    if (fromUsage > 0) return fromUsage
  }
  const u = reply.usage ?? {}
  const uIn = Number(u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? 0) || 0
  const uOut = Number(u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? 0) || 0
  const usageTokens = uIn + uOut
  const tokens = reply.tokens ?? (usageTokens > 0 ? usageTokens : estimateTokensRough(prompt) + estimateTokensRough(reply.text))
  const estimated = estimateCost(provider, model, { input_tokens: estimateTokensRough(prompt), output_tokens: estimateTokensRough(reply.text) }).total
  if (estimated > 0) return estimated
  // 未收录价格表的模型：用统一参考单价（$2 / 1M token）给出可比较的估算值。
  return tokens * 2e-6
}

function summarizeUsage(usages: Array<Record<string, unknown>>): CompareUsageSummary | undefined {
  if (usages.length === 0) return undefined
  let input = 0
  let output = 0
  for (const u of usages) {
    const num = (...keys: string[]): number => {
      for (const k of keys) if (typeof u[k] === 'number' && Number.isFinite(u[k] as number)) return u[k] as number
      return 0
    }
    input += num('input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens')
    output += num('output_tokens', 'completion_tokens', 'outputTokens', 'completionTokens')
  }
  return { inputTokens: input, outputTokens: output, totalTokens: input + output }
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length
}

function std(values: readonly number[], avg: number): number {
  if (values.length <= 1) return 0
  const variance = values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / values.length
  return Math.sqrt(variance)
}

export async function runModelCompare(input: {
  prompt: string
  models: Array<{ provider: string; model: string }>
  runner: (provider: string, model: string, prompt: string, opts?: { signal?: AbortSignal }) => Promise<ModelCompareRunnerReply>
  /** 期望输出（expect 评分用；不传时非空文本记 1 分）。 */
  expect?: string
  /** LLM 裁判运行器（未传时回退到主 runner + judgeModel）。 */
  judgeRunner?: (provider: string, model: string, prompt: string, opts?: { signal?: AbortSignal }) => Promise<ModelCompareRunnerReply>
  judge?: ModelCompareJudgeOptions
  /** 重复次数，默认 3（范围 1..10）。 */
  repeats?: number
  /** 单次调用超时，默认 60s。 */
  timeoutMs?: number
}): Promise<{ results: CompareResult[]; judgeModel?: CompareModelRef }> {
  const prompt = String(input.prompt ?? '').trim()
  if (prompt.length === 0) throw new Error('prompt is required')
  const models = (Array.isArray(input.models) ? input.models : []).filter(
    (item) => item !== null && typeof item === 'object' && typeof item.provider === 'string' && typeof item.model === 'string',
  )
  if (models.length === 0) throw new Error('at least one model is required')
  const repeats = Math.max(1, Math.min(10, Math.floor(input.repeats ?? 3)))
  const timeoutMs = Math.max(1, input.timeoutMs ?? 60_000)
  const judgeMode = input.judge?.mode ?? 'expect'
  const judgeRef =
    input.judge?.judgeModel ??
    (input.models.length > 0 ? { provider: models[0]!.provider, model: models[0]!.model } : undefined)
  const llmJudge = judgeMode === 'llm' ? judgeRef : undefined
  const runJudge = input.judgeRunner ?? input.runner

  const withTimeout = async <T,>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`model compare timeout after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
    try {
      return await Promise.race([
        fn(controller.signal),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => reject(controller.signal.reason instanceof Error ? controller.signal.reason : new Error('model compare aborted')),
            { once: true },
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  const judgeOne = async (answerText: string): Promise<{ score: number; positions: number[]; count: number; reason?: string; judgeCost: number }> => {
    if (judgeMode === 'llm' && llmJudge !== undefined) {
      const judgePrompt = [
        '你是严格的模型输出评审裁判。请根据评分标准给候选回答打 0 到 1 的小数分，只输出 JSON：{"score":0.85,"reason":"一句话理由"}。',
        `评分标准：${input.judge?.rubric ?? input.expect ?? '回答准确、切题、完整'}`,
        `原始问题：${prompt}`,
        `候选回答：${answerText}`,
      ].join('\n\n')
      try {
        const reply = await withTimeout((signal) => runJudge(llmJudge.provider, llmJudge.model, judgePrompt, { signal }))
        const parsed = parseJudgeReply(reply.text)
        const judgeCost = resolveCallCost(llmJudge.provider, llmJudge.model, judgePrompt, reply)
        return { ...parsed, positions: [], count: 0, judgeCost }
      } catch {
        return { score: 0, positions: [], count: 0, reason: '裁判调用失败', judgeCost: 0 }
      }
    }
    const detail = scoreExpectDetail(answerText, input.expect)
    return { ...detail, judgeCost: 0 }
  }

  // 多模型并行 lane；每个 lane 内 repeats 也并行（独立超时 + 独立 catch）。
  const results: CompareResult[] = await Promise.all(
    models.slice(0, 6).map(async (ref): Promise<CompareResult> => {
      const laneStarted = Date.now()
      const attempts = await Promise.all(
        Array.from({ length: repeats }, async () => {
          try {
            const reply = await withTimeout((signal) => input.runner(ref.provider, ref.model, prompt, { signal }))
            const callCost = resolveCallCost(ref.provider, ref.model, prompt, reply)
            const judged = await judgeOne(reply.text)
            return {
              ok: true as const,
              text: reply.text,
              ...(reply.tokens === undefined ? {} : { tokens: reply.tokens }),
              ...(reply.ttftMs === undefined ? {} : { ttftMs: reply.ttftMs }),
              ...(reply.usage === undefined ? {} : { usage: reply.usage }),
              cost: callCost + judged.judgeCost,
              judgeCost: judged.judgeCost,
              score: judged.score,
              positions: judged.positions,
              count: judged.count,
              ...(judged.reason !== undefined ? { reason: judged.reason } : {}),
            }
          } catch (error) {
            return {
              ok: false as const,
              error: error instanceof Error ? error.message : String(error),
            }
          }
        }),
      )

      const okOnes = attempts.filter((a): a is Extract<typeof a, { ok: true }> => a.ok)
      const failedCount = attempts.length - okOnes.length
      const scoreMean = mean(attempts.map((a) => (a.ok ? a.score : 0)))
      const scoreStd = std(attempts.map((a) => (a.ok ? a.score : 0)), scoreMean)
      const totalCost = attempts.reduce((sum, a) => sum + (a.ok ? a.cost : 0), 0)
      const costMean = attempts.length === 0 ? 0 : totalCost / attempts.length
      const judgeCostUsd = attempts.reduce((sum, a) => sum + (a.ok ? a.judgeCost : 0), 0)
      const firstOk = okOnes[0]
      const tokenValues = okOnes.map((a) => a.tokens).filter((v): v is number => v !== undefined)
      const usages = okOnes.map((a) => a.usage).filter((u): u is Record<string, unknown> => u !== undefined)
      const usageSummary = summarizeUsage(usages)
      const totalTokens =
        usageSummary !== undefined
          ? usageSummary.totalTokens
          : tokenValues.length > 0
            ? Math.round(mean(tokenValues))
            : undefined
      const ttfts = okOnes.map((a) => a.ttftMs).filter((v): v is number => v !== undefined)
      const firstError = attempts.find((a): a is Extract<typeof a, { ok: false }> => !a.ok)?.error
      const costPerPoint = costMean / (scoreMean > 0 ? scoreMean : 0.01)

      return {
        provider: ref.provider,
        model: ref.model,
        text: firstOk?.text ?? '',
        durationMs: Date.now() - laneStarted,
        ...(totalTokens === undefined ? {} : { tokens: totalTokens }),
        ...(ttfts.length > 0 ? { ttftMs: Math.round(mean(ttfts)) } : {}),
        ...(usageSummary === undefined ? {} : { usage: usageSummary }),
        cost: totalCost,
        costMean,
        score: scoreMean,
        scoreMean,
        scoreStd,
        costPerPoint,
        ...(firstOk !== undefined ? { expectPositions: firstOk.positions, expectCount: firstOk.count } : {}),
        ...(firstOk?.reason !== undefined ? { judgeReason: firstOk.reason } : {}),
        ...(judgeCostUsd > 0 ? { judgeCostUsd } : {}),
        ...(failedCount > 0 ? { failedRepeats: failedCount } : {}),
        repeats,
        ...(firstOk === undefined && firstError !== undefined ? { error: firstError } : {}),
      }
    }),
  )

  return { results, ...(llmJudge !== undefined ? { judgeModel: llmJudge } : {}) }
}
