/**
 * 工具调用统计（P1-18）。
 *
 * 记录每个工具的调用次数、失败次数、总耗时、平均耗时、最近调用时间。
 * 只保留进程内聚合，不落盘；`toolStats.reset` 清零。
 */
export interface ToolStat {
  name: string
  calls: number
  errors: number
  totalMs: number
  avgMs: number
  lastAt: number
  /** 错误码 → 次数（P3-14 错误分类）。 */
  errorsByCode: Record<string, number>
  /** X-6：工具结果 token 归因。 */
  totalResultTokens: number
  maxResultTokens: number
  p95ResultTokens: number
  totalResultChars: number
}

export interface RecordToolCallOptions {
  durationMs: number
  isError: boolean
  code?: string
  resultChars?: number
  resultTokens?: number
  sessionId?: string
  turn?: number
  step?: number
}

interface ToolStatEntry {
  calls: number
  errors: number
  totalMs: number
  lastAt: number
  errorsByCode: Map<string, number>
  totalResultTokens: number
  totalResultChars: number
  /** 最近 N 次结果 token（有界环形保留，用于 p95 / max 计算）。 */
  recentTokens: number[]
  bySession: Map<string, { tokens: number; calls: number }>
}

const MAX_TOKEN_SAMPLES = 1_000
const MAX_SESSION_BUCKETS = 500

const stats = new Map<string, ToolStatEntry>()

/** X-6：兼容旧位置参数签名 `(name, durationMs, isError, code?)` 与新对象签名。 */
export function recordToolCall(name: string, options: RecordToolCallOptions): void
export function recordToolCall(name: string, durationMs: number, isError: boolean, code?: string): void
export function recordToolCall(
  name: string,
  arg2: number | RecordToolCallOptions,
  arg3?: boolean,
  arg4?: string,
): void {
  const key = name.trim()
  if (key.length === 0) return
  const opts: RecordToolCallOptions =
    typeof arg2 === 'number'
      ? { durationMs: arg2, isError: arg3 === true, ...(arg4 === undefined ? {} : { code: arg4 }) }
      : arg2
  const current = stats.get(key) ?? {
    calls: 0,
    errors: 0,
    totalMs: 0,
    lastAt: 0,
    errorsByCode: new Map<string, number>(),
    totalResultTokens: 0,
    totalResultChars: 0,
    recentTokens: [],
    bySession: new Map<string, { tokens: number; calls: number }>(),
  }
  current.calls += 1
  if (opts.isError) {
    current.errors += 1
    const codeKey = opts.code !== undefined && opts.code.length > 0 ? opts.code : 'UNKNOWN'
    current.errorsByCode.set(codeKey, (current.errorsByCode.get(codeKey) ?? 0) + 1)
  }
  current.totalMs += Math.max(0, opts.durationMs)
  current.lastAt = Date.now()
  const tokens = Math.max(0, Math.round(opts.resultTokens ?? 0))
  const chars = Math.max(0, Math.round(opts.resultChars ?? 0))
  current.totalResultTokens += tokens
  current.totalResultChars += chars
  if (tokens > 0 || opts.resultTokens !== undefined) {
    current.recentTokens.push(tokens)
    if (current.recentTokens.length > MAX_TOKEN_SAMPLES) current.recentTokens.shift()
  }
  if (opts.sessionId !== undefined && opts.sessionId.length > 0) {
    const bucket = current.bySession.get(opts.sessionId)
    if (bucket !== undefined) {
      bucket.tokens += tokens
      bucket.calls += 1
    } else if (current.bySession.size < MAX_SESSION_BUCKETS) {
      current.bySession.set(opts.sessionId, { tokens, calls: 1 })
    }
  }
  stats.set(key, current)
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1))
  return sorted[idx] ?? 0
}

export function listToolStats(): ToolStat[] {
  return [...stats.entries()]
    .map(([name, value]) => ({
      name,
      calls: value.calls,
      errors: value.errors,
      totalMs: value.totalMs,
      avgMs: value.calls === 0 ? 0 : Math.round(value.totalMs / value.calls),
      lastAt: value.lastAt,
      errorsByCode: Object.fromEntries(value.errorsByCode),
      totalResultTokens: value.totalResultTokens,
      maxResultTokens: value.recentTokens.reduce((m, t) => Math.max(m, t), 0),
      p95ResultTokens: percentile95(value.recentTokens),
      totalResultChars: value.totalResultChars,
    }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
}

/** X-6：按工具聚合结果 token 消耗（Top 工具排行 / `tool.tokenUsage` RPC）。 */
export function listToolTokenUsage(limit = 50): Array<{
  name: string
  tool: string
  calls: number
  totalTokens: number
  totalResultTokens: number
  avgTokens: number
  maxTokens: number
  p95Tokens: number
  topSessions: Array<{ sessionId: string; tokens: number; calls: number }>
}> {
  const rows = [...stats.entries()].map(([name, value]) => {
    const maxTokens = value.recentTokens.reduce((m, t) => Math.max(m, t), 0)
    return {
      name,
      tool: name,
      calls: value.calls,
      totalTokens: value.totalResultTokens,
      totalResultTokens: value.totalResultTokens,
      avgTokens: value.calls === 0 ? 0 : Math.round(value.totalResultTokens / value.calls),
      maxTokens,
      p95Tokens: percentile95(value.recentTokens),
      topSessions: [...value.bySession.entries()]
        .map(([sessionId, bucket]) => ({ sessionId, tokens: bucket.tokens, calls: bucket.calls }))
        .sort((a, b) => b.tokens - a.tokens)
        .slice(0, 5),
    }
  })
  return rows
    .sort((a, b) => b.totalTokens - a.totalTokens || b.maxTokens - a.maxTokens || a.name.localeCompare(b.name))
    .slice(0, Math.max(1, Math.min(200, limit)))
}

/** 工具健康摘要（P3-14）。 */
export function toolHealth(): {
  totalCalls: number
  totalErrors: number
  errorRate: number
  topErrors: Array<{ code: string; count: number }>
  unhealthy: string[]
} {
  let totalCalls = 0
  let totalErrors = 0
  const codes = new Map<string, number>()
  const unhealthy: string[] = []
  for (const [name, value] of stats) {
    totalCalls += value.calls
    totalErrors += value.errors
    for (const [code, count] of value.errorsByCode) codes.set(code, (codes.get(code) ?? 0) + count)
    if (value.calls >= 5 && value.errors / value.calls >= 0.2) unhealthy.push(name)
  }
  const topErrors = [...codes.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10)
  return {
    totalCalls,
    totalErrors,
    errorRate: totalCalls === 0 ? 0 : Math.round((totalErrors / totalCalls) * 1000) / 1000,
    topErrors,
    unhealthy,
  }
}

export function resetToolStats(): number {
  const count = stats.size
  stats.clear()
  return count
}
