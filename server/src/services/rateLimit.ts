/**
 * B-1：入站连接器 / webhook 固定窗口令牌桶限流（每 key 每分钟默认 30 次）。
 *
 * 进程内轻量实现，不引入第三方依赖。窗口过期自动清理过期键，避免 key 无限增长。
 * 限额读取顺序：显式传入的 limit > 环境变量 `WEXORA_INBOUND_RATE_LIMIT_PER_MIN` > 30。
 */

export const DEFAULT_INBOUND_RATE_LIMIT = 30

interface WindowEntry {
  count: number
  resetAt: number
}

export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, WindowEntry>()
  private lastSweep = 0

  constructor(private readonly windowMs = 60_000) {}

  consume(
    key: string,
    limitPerMinute?: number,
    now = Date.now(),
  ): { ok: boolean; remaining: number; retryAfterSec: number } {
    const limit = Math.max(
      1,
      Math.floor(
        limitPerMinute ??
          Number(process.env.WEXORA_INBOUND_RATE_LIMIT_PER_MIN ?? DEFAULT_INBOUND_RATE_LIMIT),
      ),
    )
    const effectiveLimit = Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_INBOUND_RATE_LIMIT
    if (now - this.lastSweep > this.windowMs * 2) {
      this.lastSweep = now
      for (const [k, entry] of this.windows) {
        if (entry.resetAt <= now) this.windows.delete(k)
      }
    }
    let entry = this.windows.get(key)
    if (entry === undefined || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.windowMs }
      this.windows.set(key, entry)
    }
    entry.count += 1
    const allowed = entry.count <= effectiveLimit
    return {
      ok: allowed,
      remaining: Math.max(0, effectiveLimit - entry.count),
      retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    }
  }
}

/** 连接器入站（`bot-connector`）与自动化 webhook（`bot-hook`）共用一个全局限流器。 */
export const inboundRateLimiter = new FixedWindowRateLimiter()
