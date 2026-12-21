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
}

const stats = new Map<
  string,
  { calls: number; errors: number; totalMs: number; lastAt: number; errorsByCode: Map<string, number> }
>()

export function recordToolCall(name: string, durationMs: number, isError: boolean, code?: string): void {
  const key = name.trim()
  if (key.length === 0) return
  const current = stats.get(key) ?? {
    calls: 0,
    errors: 0,
    totalMs: 0,
    lastAt: 0,
    errorsByCode: new Map<string, number>(),
  }
  current.calls += 1
  if (isError) {
    current.errors += 1
    const codeKey = code !== undefined && code.length > 0 ? code : 'UNKNOWN'
    current.errorsByCode.set(codeKey, (current.errorsByCode.get(codeKey) ?? 0) + 1)
  }
  current.totalMs += Math.max(0, durationMs)
  current.lastAt = Date.now()
  stats.set(key, current)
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
    }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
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
