/**
 * 定时调度（P5-08）。
 *
 * 轻量间隔调度器：每 30s 检查一次到期任务，调用 `WorkflowService.run`。
 * 不是完整 cron；支持「每 N 秒 / 每 N 分钟 / 每 N 小时」。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface Schedule {
  id: string
  name: string
  workflowId: string
  intervalMs: number
  enabled: boolean
  lastRunAt: number
  nextRunAt: number
  createdAt: number
}

export interface ScheduleRunner {
  run(workflowId: string, inputs: Record<string, unknown>): Promise<unknown>
}

const FILE = path.join(ensureDataDir(), 'schedules.json')
const TICK_MS = 30_000

function load(): Schedule[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { schedules?: Schedule[] }
    return Array.isArray(parsed.schedules) ? parsed.schedules : []
  } catch {
    return []
  }
}

export class SchedulerService {
  private schedules: Schedule[] = load()
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(private readonly runner: ScheduleRunner) {}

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

  list(): { schedules: Schedule[] } {
    return { schedules: this.schedules.map((item) => ({ ...item })) }
  }

  create(input: { name: string; workflowId: string; intervalMs: number; enabled?: boolean }): Schedule {
    const name = String(input.name ?? '').trim()
    const workflowId = String(input.workflowId ?? '').trim()
    const intervalMs = Number(input.intervalMs)
    if (name.length === 0) throw new Error('schedule name is required')
    if (workflowId.length === 0) throw new Error('workflowId is required')
    if (!Number.isFinite(intervalMs) || intervalMs < 10_000) {
      throw new Error('intervalMs must be >= 10000')
    }
    const now = Date.now()
    const schedule: Schedule = {
      id: `sch-${randomUUID()}`,
      name,
      workflowId,
      intervalMs,
      enabled: input.enabled !== false,
      lastRunAt: 0,
      nextRunAt: now + intervalMs,
      createdAt: now,
    }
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
    if (enabled) schedule.nextRunAt = Date.now() + schedule.intervalMs
    this.persist()
    return { ...schedule }
  }

  async runNow(id: string): Promise<{ started: true }> {
    const schedule = this.schedules.find((item) => item.id === id)
    if (schedule === undefined) throw new Error(`schedule not found: ${id}`)
    await this.fire(schedule)
    return { started: true }
  }

  /** 检查到期任务并触发；测试 / 手动 tick 用。 */
  async tick(): Promise<number> {
    const now = Date.now()
    let fired = 0
    for (const schedule of this.schedules) {
      if (!schedule.enabled || schedule.nextRunAt > now) continue
      await this.fire(schedule)
      fired += 1
    }
    return fired
  }

  private async fire(schedule: Schedule): Promise<void> {
    schedule.lastRunAt = Date.now()
    schedule.nextRunAt = Date.now() + schedule.intervalMs
    this.persist()
    try {
      await this.runner.run(schedule.workflowId, {})
    } catch (error) {
      console.error(`[wexora-server] 定时工作流 ${schedule.name} 执行失败：`, error)
    }
  }
}
