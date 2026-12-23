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
  /** 连续失败计数（不落盘语义，重启后归零）。 */
  consecutiveFailures?: number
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
    return Array.isArray(parsed.schedules) ? parsed.schedules : []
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
    if (enabled) schedule.nextRunAt = computeNext(schedule, Date.now())
    this.persist()
    return { ...schedule }
  }

  async runNow(id: string): Promise<{ started: true }> {
    const schedule = this.schedules.find((item) => item.id === id)
    if (schedule === undefined) throw new Error(`schedule not found: ${id}`)
    await this.fire(schedule, 0)
    return { started: true }
  }

  /** 检查到期任务并触发；测试 / 手动 tick 用。 */
  async tick(): Promise<number> {
    const now = Date.now()
    let fired = 0
    for (const schedule of this.schedules) {
      if (!schedule.enabled || schedule.nextRunAt > now) continue
      await this.fire(schedule, 0)
      fired += 1
    }
    return fired
  }

  /**
   * 触发一次。
   *
   * `attempt` 是重试次数（0 = 首次）。失败时按 `retryBackoffMs` 安排下一次，
   * 并把 `nextRunAt` 指向重试时间；重试耗尽后回调 `failureHandler`。
   */
  private async fire(schedule: Schedule, attempt: number): Promise<void> {
    const now = Date.now()
    schedule.lastRunAt = now
    schedule.consecutiveFailures = 0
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
      schedule.consecutiveFailures = 0
      schedule.nextRunAt = computeNext(schedule, now)
      this.persist()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const maxAttempts = schedule.retryMax ?? 0
      const backoff = schedule.retryBackoffMs ?? []
      const isFinal = attempt >= maxAttempts
      this.taskCenter?.upsert({ ...base, status: isFinal ? 'failed' : 'running', error: message })
      schedule.consecutiveFailures = (schedule.consecutiveFailures ?? 0) + 1
      if (isFinal) {
        schedule.nextRunAt = computeNext(schedule, now)
        // 连续失败到阈值：自动停用，避免夜里反复失败刷屏。
        const limit = schedule.disableAfterFailures ?? 0
        if (limit > 0 && schedule.consecutiveFailures >= limit) {
          schedule.enabled = false
        }
      } else {
        const delay = backoff.length === 0 ? 60_000 : backoff[Math.min(attempt, backoff.length - 1)] ?? 60_000
        schedule.nextRunAt = now + delay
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