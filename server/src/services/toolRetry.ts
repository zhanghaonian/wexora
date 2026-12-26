/**
 * 工具重试与熔断（P1-05 / P1-06）。
 *
 * - 只对幂等读工具做自动重试；写 / 执行类工具不自动重试，避免重复副作用。
 * - 只对瞬态错误重试（超时 / 网络 / 上游 / 限流）。
 * - 连续失败达到阈值后打开熔断，冷却期内直接拒绝，避免模型反复撞同一堵墙。
 */

/** 可自动重试的工具（幂等读 / 网络读）。job_output 是实时流轮询，不自动重试（T-12）。 */
const RETRYABLE_TOOLS = new Set([
  'read_file',
  'list_dir',
  'glob',
  'search_text',
  'web_fetch',
  'web_search',
  'job_list',
  'workflow_list',
  'workflow_status',
])

/**
 * 瞬态错误码（工具返回的 error.code）。
 * T-12：移除确定性策略 / 配置 / 兜底异常（NETWORK_BLOCKED、NETWORK_NOT_ALLOWED、
 * SEARCH_PROVIDER_UNCONFIGURED、TOOL_FAILED），避免无意义重试与误触发熔断。
 */
const TRANSIENT_CODES = new Set([
  'TIMEOUT',
  // G-4：宿主给工具设的截止时间到点。只有幂等读工具在 RETRYABLE_TOOLS 里，
  // 所以不会重复执行 `run_command` 这类有副作用的工具。
  'TOOL_TIMEOUT',
  'UPSTREAM',
  'RATE_LIMIT',
  'FETCH_FAILED',
  'WEB_NETWORK_ERROR',
  'WEB_SEARCH_NETWORK_ERROR',
])

export interface RetryDecision {
  retry: boolean
  maxAttempts: number
  backoffMs: number
}

export interface RetryConfig {
  maxAttempts: number
  backoffMs: number
  circuitThreshold: number
  circuitWindowMs: number
  circuitOpenMs: number
}

const DEFAULT_CONFIG: RetryConfig = {
  maxAttempts: 3,
  backoffMs: 300,
  circuitThreshold: 5,
  circuitWindowMs: 60_000,
  circuitOpenMs: 30_000,
}

const overrides = new Map<string, Partial<RetryConfig>>()

function configOf(name: string): RetryConfig {
  return { ...DEFAULT_CONFIG, ...(overrides.get(name) ?? {}) }
}

/** 设置单个工具的重试 / 熔断参数；空 patch 删除覆盖。 */
export function setRetryConfig(name: string, patch: Partial<RetryConfig>): RetryConfig {
  const key = name.trim()
  if (key.length === 0) throw new Error('tool name is required')
  const next = { ...(overrides.get(key) ?? {}), ...patch }
  for (const [field, value] of Object.entries(next)) {
    if (value !== undefined && (!Number.isFinite(value) || (value as number) < 0)) {
      throw new Error(`${field} must be a non-negative number`)
    }
  }
  overrides.set(key, next)
  return configOf(key)
}

export function getRetryConfig(name: string): RetryConfig {
  return configOf(name)
}

export function listRetryConfigs(): Array<{ name: string; config: RetryConfig }> {
  return [...overrides.keys()].map((name) => ({ name, config: configOf(name) }))
}

export function resetRetryConfig(name?: string): number {
  if (name !== undefined) {
    const had = overrides.delete(name)
    return had ? 1 : 0
  }
  const count = overrides.size
  overrides.clear()
  return count
}

export function retryDecision(name: string, code: string | undefined): RetryDecision {
  if (!RETRYABLE_TOOLS.has(name)) return { retry: false, maxAttempts: 1, backoffMs: 0 }
  if (code !== undefined && !TRANSIENT_CODES.has(code)) {
    return { retry: false, maxAttempts: 1, backoffMs: 0 }
  }
  const config = configOf(name)
  return { retry: true, maxAttempts: Math.max(1, config.maxAttempts), backoffMs: config.backoffMs }
}

/** 可中止的 sleep；取消时 reject。 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(new Error('工具已取消'))
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      reject(new Error('工具已取消'))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ------------------------------------------------------------------ 熔断

interface BreakerState {
  failures: number
  windowStart: number
  openUntil: number
}

const breakers = new Map<string, BreakerState>()

/** 熔断键：带会话时按会话隔离（P1-26）。 */
function breakerKey(name: string, sessionId?: string): string {
  return sessionId === undefined || sessionId.length === 0 ? name : `${sessionId}:${name}`
}

/** 熔断是否打开。 */
export function isCircuitOpen(name: string, sessionId?: string): boolean {
  const state = breakers.get(breakerKey(name, sessionId))
  if (state === undefined) return false
  if (state.openUntil > Date.now()) return true
  if (state.openUntil !== 0) {
    // 冷却结束，重置计数。
    state.failures = 0
    state.windowStart = Date.now()
    state.openUntil = 0
  }
  return false
}

/**
 * 记录一次工具结果；连续失败达到阈值打开熔断。
 *
 * P1-26：按会话隔离，且确定性错误（文件不存在 / 参数错误）不计数——
 * 之前一个会话的缺文件错误会熔断所有会话的该工具。
 */
export function recordToolOutcome(name: string, isError: boolean, code?: string, sessionId?: string): void {
  if (isError && code !== undefined && !TRANSIENT_CODES.has(code)) return
  const now = Date.now()
  const config = configOf(name)
  const key = breakerKey(name, sessionId)
  const state = breakers.get(key) ?? { failures: 0, windowStart: now, openUntil: 0 }
  if (!isError) {
    state.failures = 0
    state.windowStart = now
    state.openUntil = 0
    breakers.set(key, state)
    return
  }
  if (now - state.windowStart > config.circuitWindowMs) {
    state.failures = 0
    state.windowStart = now
  }
  state.failures += 1
  if (state.failures >= config.circuitThreshold) {
    state.openUntil = now + config.circuitOpenMs
    state.failures = 0
  }
  breakers.set(key, state)
}

/** 手动重置熔断（测试 / 管理工具用）。 */
export function resetCircuit(name?: string): number {
  if (name !== undefined) {
    let removed = 0
    for (const key of [...breakers.keys()]) {
      if (key === name || key.endsWith(`:${name}`)) {
        breakers.delete(key)
        removed += 1
      }
    }
    return removed
  }
  const count = breakers.size
  breakers.clear()
  return count
}

/** 当前熔断状态（诊断用）。 */
export function circuitSnapshot(): Array<{ name: string; failures: number; openUntil: number }> {
  return [...breakers.entries()].map(([key, state]) => ({
    name: key,
    failures: state.failures,
    openUntil: state.openUntil,
  }))
}
