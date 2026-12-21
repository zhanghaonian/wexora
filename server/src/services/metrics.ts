/**
 * 运行指标（P9-02 / P9-09）：回合延迟、错误率、内存、事件循环延迟。
 */
export interface TurnMetric {
  sessionId: string
  provider: string
  model: string
  durationMs: number
  tokens: number
  error: boolean
  at: number
}

const turns: TurnMetric[] = []
const errors = new Map<string, number>()
const MAX_TURNS = 1_000
let eventLoopLagMs = 0

// 事件循环延迟采样：每 5s 测一次。
let lastTick = Date.now()
const timer = setInterval(() => {
  const now = Date.now()
  eventLoopLagMs = Math.max(0, now - lastTick - 5_000)
  lastTick = now
}, 5_000)
if (typeof timer.unref === 'function') timer.unref()

export function recordTurn(input: {
  sessionId: string
  provider: string
  model: string
  durationMs: number
  tokens: number
  error: boolean
}): void {
  turns.push({ ...input, at: Date.now() })
  if (turns.length > MAX_TURNS) turns.splice(0, turns.length - MAX_TURNS)
  if (input.error) recordError('turn-error')
}

export function recordError(type: string): void {
  const key = String(type ?? 'unknown')
  errors.set(key, (errors.get(key) ?? 0) + 1)
}

export function metricsSnapshot(): {
  uptimeSec: number
  heapUsedMb: number
  rssMb: number
  eventLoopLagMs: number
  turns: { total: number; errors: number; errorRate: number; avgDurationMs: number; p95DurationMs: number; totalTokens: number }
  errors: Array<{ type: string; count: number }>
} {
  const memory = process.memoryUsage()
  const recent = turns.slice(-500)
  const durations = recent.map((turn) => turn.durationMs).sort((a, b) => a - b)
  const errorCount = recent.filter((turn) => turn.error).length
  return {
    uptimeSec: Math.round(process.uptime()),
    heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
    rssMb: Math.round(memory.rss / 1024 / 1024),
    eventLoopLagMs,
    turns: {
      total: recent.length,
      errors: errorCount,
      errorRate: recent.length === 0 ? 0 : Math.round((errorCount / recent.length) * 1000) / 1000,
      avgDurationMs: durations.length === 0 ? 0 : Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length),
      p95DurationMs: durations.length === 0 ? 0 : durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] as number,
      totalTokens: recent.reduce((sum, turn) => sum + turn.tokens, 0),
    },
    errors: [...errors.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
  }
}
