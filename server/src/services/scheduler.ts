/**
 * 定时调度（P4-2 / P4-3）。
 *
 * 两种触发方式：
 *   - `cron`：标准 5 段表达式（`分 时 日 月 周`），见 `cron.ts`；
 *   - `intervalMs`：每 N 毫秒（快捷方式，>= 10s）。
 *
 * 失败重试（P4-3）：按 `backoffMs` 退避重试，最终失败时回调 `onFailure`
 * （由 index.ts 接到系统通知 + 审计）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { describeCron, nextCronRun, parseCron, type CronSpec } from './cron.js'
import type { TaskCenter } from './taskCenter.js'

export interface Schedule {
  id: string
  name: string
  workflowId: string
  /** 间隔触发（毫秒）。与 `cron` 二选一。 */
  intervalMs: number
  /** cron 表达式。与 `intervalMs` 二选一。 */
  cron?: string
  enabled: boolean
  lastRunAt: number
  nextRunAt: number
  createdAt: number
  /** P4-3：失败重试次数（默认 0）。 */
  retryMax?: number
  /** P4-3：退避间隔（毫秒），按顺序取；超出长度用最后一个。 */
  retryBackoffMs?: number[]
  /** P4-3：连续失败多少次后自动停用（默认 0 = 不停用）。 */
  disableAfterFailures?: number
  /** 连续失败计数（P5-5：落盘，重启后恢复）。 */
  consecutiveFailures?: number
  /** P4-3：下一次触发要使用的重试次数（0 = 首次）。 */
  nextAttempt?: number
  /** P5-5：最近一次失败时间（毫秒）。 */
  lastFailureAt?: number
  /** P5-5：最近一次失败原因（截断到 500 字）。 */
  lastError?: string
  /** P5-5：进程重启后恢复重试链的时间（毫秒）。 */
  recoveredAt?: number
}

export interface ScheduleRunner {
  run(workflowId: string, inputs: Record<string, unknown>): Promise<unknown>
}

export interface ScheduleFailure {
  scheduleId: string
  name: string
  workflowId: string
  attempt: number
  maxAttempts: number
  error: string
  /** 最终失败（重试耗尽）时为 true。 */
  final: boolean
}

const FILE = path.join(ensureDataDir(), 'schedules.json')
const TICK_MS = 30_000
const MIN_INTERVAL_MS = 10_000

function load(): Schedule[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { schedules?: Schedule[] }
    const schedules = Array.isArray(parsed.schedules) ? parsed.schedules : []
    // P5-5：重启恢复。落盘的 nextAttempt > 0 表示进程退出时还挂着一条重试链；
    // 把 nextRunAt 归一化到「现在」，让 start() 后的第一个 tick 立刻接着跑，
    // 而不是因为时间戳过期被跳过 / 或者等到下一个 cron 周期。
    const now = Date.now()
    for (const schedule of schedules) {
      if ((schedule.nextAttempt ?? 0) > 0) {
        schedule.recoveredAt = now
        if (!(schedule.nextRunAt > 0)) schedule.nextRunAt = now
      }
    }
    return schedules
  } catch {
    return []
  }
}

/** 计算下一次触发时间。 */
function computeNext(schedule: Schedule, after: number): number {
  if (schedule.cron !== undefined && schedule.cron.length > 0) {
    try {
      const spec = parseCron(schedule.cron)
      const next = nextCronRun(spec, after)
      if (next !== undefined) return next
    } catch {
      /* 表达式非法：退回间隔语义 */
    }
  }
  return after + Math.max(MIN_INTERVAL_MS, schedule.intervalMs)
}

export class SchedulerService {
  private schedules: Schedule[] = load()
  private timer: ReturnType<typeof setInterval> | undefined
  /** P2-7：任务中心（可选；由 index.ts 注入）。 */
  private taskCenter: TaskCenter | undefined
  /** P4-3：失败回调（通知 / 审计）。 */
  private failureHandler: ((failure: ScheduleFailure) => void) | undefined

  constructor(private readonly runner: ScheduleRunner) {}

  setTaskCenter(center: TaskCenter): void {
    this.taskCenter = center
  }

  setFailureHandler(handler: (failure: ScheduleFailure) => void): void {
    this.failureHandler = handler
  }

  private persist(): void {
    safeAtomicWriteFileSync(FILE, JSON.stringify({ schedules: this.schedules }, null, 2), 'schedules')
  }

  start(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** P5-5：调度器状态摘要（健康探针 / 运维面板）。 */
  status(now: number = Date.now()): {
    total: number
    enabled: number
    overdue: number
    retrying: number
    recovered: number
    lastFailure: { scheduleId: string; name: string; error: string; at: number } | null
  } {
    const enabled = this.schedules.filter((item) => item.enabled)
    const lastFailure = this.schedules
      .filter((item) => item.lastFailureAt !== undefined)
      .sort((a, b) => (b.lastFailureAt ?? 0) - (a.lastFailureAt ?? 0))[0]
    return {
      total: this.schedules.length,
      enabled: enabled.length,
      overdue: enabled.filter((item) => item.nextRunAt <= now).length,
      retrying: this.schedules.filter((item) => (item.nextAttempt ?? 0) > 0).length,
      recovered: this.schedules.filter((item) => item.recoveredAt !== undefined).length,
      lastFailure:
        lastFailure === undefined
          ? null
          : {
              scheduleId: lastFailure.id,
              name: lastFailure.name,
              error: lastFailure.lastError ?? '',
              at: lastFailure.lastFailureAt ?? 0,
            },
    }
  }

  list(): { schedules: Array<Schedule & { description: string }> } {
    return {
      schedules: this.schedules.map((item) => ({ ...item, description: this.describe(item) })),
    }
  }

  /** 人类可读的触发描述（设置面板用）。 */
  describe(schedule: Schedule): string {
    if (schedule.cron !== undefined && schedule.cron.length > 0) {
      try {
        return describeCron(parseCron(schedule.cron))
      } catch {
        return `cron 表达式非法：${schedule.cron}`
      }
    }
    const ms = schedule.intervalMs
    if (ms % 3_600_000 === 0) return `每 ${ms / 3_600_000} 小时`
    if (ms % 60_000 === 0) return `每 ${ms / 60_000} 分钟`
    return `每 ${Math.round(ms / 1000)} 秒`
  }

  create(input: {
    name: string
    workflowId: string
    intervalMs?: number
    cron?: string
    enabled?: boolean
    retryMax?: number
    retryBackoffMs?: number[]
    disableAfterFailures?: number
  }): Schedule {
    const name = String(input.name ?? '').trim()
    const workflowId = String(input.workflowId ?? '').trim()
    if (name.length === 0) throw new Error('schedule name is required')
    if (workflowId.length === 0) throw new Error('workflowId is required')
    const cron = typeof input.cron === 'string' ? input.cron.trim() : ''
    const intervalMs = Number(input.intervalMs ?? 0)
    if (cron.length === 0 && (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS)) {
      throw new Error(`intervalMs must be >= ${MIN_INTERVAL_MS}（或提供 cron 表达式）`)
    }
    if (cron.length > 0) parseCron(cron) // 非法表达式直接报错
    const now = Date.now()
    const schedule: Schedule = {
      id: `sch-${randomUUID()}`,
      name,
      workflowId,
      intervalMs: Number.isFinite(intervalMs) && intervalMs >= MIN_INTERVAL_MS ? intervalMs : MIN_INTERVAL_MS,
      ...(cron.length === 0 ? {} : { cron }),
      enabled: input.enabled !== false,
      lastRunAt: 0,
      nextRunAt: now + (cron.length === 0 ? intervalMs : 0),
      createdAt: now,
      ...(typeof input.retryMax === 'number' && input.retryMax > 0 ? { retryMax: Math.floor(input.retryMax) } : {}),
      ...(Array.isArray(input.retryBackoffMs) && input.retryBackoffMs.length > 0
        ? { retryBackoffMs: input.retryBackoffMs.filter((value) => Number.isFinite(value) && value > 0) }
        : {}),
      ...(typeof input.disableAfterFailures === 'number' && input.disableAfterFailures > 0
        ? { disableAfterFailures: Math.floor(input.disableAfterFailures) }
        : {}),
      consecutiveFailures: 0,
      nextAttempt: 0,
    }
    // cron 的下一次触发时间要按表达式算。
    schedule.nextRunAt = computeNext(schedule, now)
    this.schedules.push(schedule)
    this.persist()
    return { ...schedule }
  }

  remove(id: string): boolean {
    const before = this.schedules.length
    this.schedules = this.schedules.filter((item) => item.id !== id)
    if (this.schedules.length === before) return false
    this.persist()
    return true
  }

  setEnabled(id: string, enabled: boolean): Schedule | undefined {
    const schedule = this.schedules.find((item) => item.id === id)
    if (schedule === undefined) return undefined
    schedule.enabled = enabled
    if (enabled) {
      schedule.nextAttempt = 0
      schedule.nextRunAt = computeNext(schedule, Date.now())
    }
    this.persist()
    return { ...schedule }
  }

  async runNow(id: string): Promise<{ started: true }> {
    const schedule = this.schedules.find((item) => item.id === id)
    if (schedule === undefined) throw new Error(`schedule not found: ${id}`)
    // 手动触发按首次执行处理，清掉可能挂起的重试链。
    schedule.nextAttempt = 0
    await this.fire(schedule, 0, Date.now())
    return { started: true }
  }

  /** 检查到期任务并触发；测试 / 手动 tick 用（可注入时钟）。 */
  async tick(now: number = Date.now()): Promise<number> {
    let fired = 0
    for (const schedule of this.schedules) {
      if (!schedule.enabled || schedule.nextRunAt > now) continue
      // P4-3：重试链由 nextAttempt 驱动；首次触发为 0。
      await this.fire(schedule, schedule.nextAttempt ?? 0, now)
      fired += 1
    }
    return fired
  }

  /**
   * 触发一次。
   *
   * `attempt` 是重试次数（0 = 首次）。失败时按 `retryBackoffMs` 安排下一次，
   * 并把 `nextRunAt` 指向重试时间、`nextAttempt` 指向下一次尝试序号；
   * 重试耗尽后回调 `failureHandler`，连续失败到阈值时自动停用。
   */
  private async fire(schedule: Schedule, attempt: number, now: number = Date.now()): Promise<void> {
    schedule.lastRunAt = now
    this.persist()
    const taskId = `schedule:${schedule.id}:${now}:${attempt}`
    const base = {
      id: taskId,
      kind: 'schedule' as const,
      refId: schedule.id,
      title: `定时任务 ${schedule.name}${attempt > 0 ? `（第 ${attempt} 次重试）` : ''}`,
    }
    this.taskCenter?.upsert({ ...base, status: 'running' })
    try {
      await this.runner.run(schedule.workflowId, {})
      this.taskCenter?.upsert({ ...base, status: 'completed' })
      // P4-3：成功才清零连续失败计数，并结束重试链。
      schedule.consecutiveFailures = 0
      schedule.nextAttempt = 0
      schedule.nextRunAt = computeNext(schedule, now)
      delete schedule.lastFailureAt
      delete schedule.lastError
      delete schedule.recoveredAt
      this.persist()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const maxAttempts = schedule.retryMax ?? 0
      const backoff = schedule.retryBackoffMs ?? []
      const isFinal = attempt >= maxAttempts
      this.taskCenter?.upsert({ ...base, status: isFinal ? 'failed' : 'running', error: message })
      if (isFinal) {
        // 一次完整执行（含重试）失败才计一次连续失败。
        schedule.consecutiveFailures = (schedule.consecutiveFailures ?? 0) + 1
        schedule.nextAttempt = 0
        schedule.nextRunAt = computeNext(schedule, now)
        schedule.lastFailureAt = now
        schedule.lastError = message.slice(0, 500)
        // 连续失败到阈值：自动停用，避免夜里反复失败刷屏。
        const limit = schedule.disableAfterFailures ?? 0
        if (limit > 0 && schedule.consecutiveFailures >= limit) {
          schedule.enabled = false
        }
      } else {
        const delay = backoff.length === 0 ? 60_000 : backoff[Math.min(attempt, backoff.length - 1)] ?? 60_000
        schedule.nextAttempt = attempt + 1
        schedule.nextRunAt = now + delay
        schedule.lastFailureAt = now
        schedule.lastError = message.slice(0, 500)
      }
      this.persist()
      console.error(`[wexora-server] 定时工作流 ${schedule.name} 执行失败（第 ${attempt + 1}/${maxAttempts + 1} 次）：`, error)
      this.failureHandler?.({
        scheduleId: schedule.id,
        name: schedule.name,
        workflowId: schedule.workflowId,
        attempt: attempt + 1,
        maxAttempts: maxAttempts + 1,
        error: message,
        final: isFinal,
      })
    }
  }
}
