/**
 * 事件触发（P5-09）。
 *
 * 三种触发器：
 *   - file：监听文件 / 目录变化（fs.watch，1s 防抖）；
 *   - message：会话回合结束时触发（订阅 mux 事件流）；
 *   - webhook：POST /api/trigger/<id> 触发。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { eventBus } from './events.js'

export type TriggerType = 'file' | 'message' | 'webhook'

export interface Trigger {
  id: string
  name: string
  type: TriggerType
  workflowId: string
  enabled: boolean
  /** file: 监听路径；message/webhook: 预留。 */
  config: Record<string, unknown>
  createdAt: number
}

export interface TriggerRunner {
  run(workflowId: string, inputs: Record<string, unknown>): Promise<unknown>
}

const FILE = path.join(ensureDataDir(), 'triggers.json')

function load(): Trigger[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { triggers?: Trigger[] }
    return Array.isArray(parsed.triggers) ? parsed.triggers : []
  } catch {
    return []
  }
}

export class TriggerService {
  private triggers: Trigger[] = load()
  private readonly watchers = new Map<string, fs.FSWatcher>()
  private readonly debounce = new Map<string, ReturnType<typeof setTimeout>>()
  private unsubscribe: (() => void) | undefined

  constructor(private readonly runner: TriggerRunner) {}

  private persist(): void {
    safeAtomicWriteFileSync(FILE, JSON.stringify({ triggers: this.triggers }, null, 2), 'triggers')
  }

  start(): void {
    this.subscribeMessage()
    for (const trigger of this.triggers) {
      if (trigger.enabled) this.watch(trigger)
    }
  }

  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    for (const timer of this.debounce.values()) clearTimeout(timer)
    this.debounce.clear()
  }

  list(): { triggers: Trigger[] } {
    return { triggers: this.triggers.map((item) => ({ ...item, config: { ...item.config } })) }
  }

  create(input: {
    name: string
    type: TriggerType
    workflowId: string
    config?: Record<string, unknown>
    enabled?: boolean
  }): Trigger {
    const name = String(input.name ?? '').trim()
    const workflowId = String(input.workflowId ?? '').trim()
    if (name.length === 0) throw new Error('trigger name is required')
    if (workflowId.length === 0) throw new Error('workflowId is required')
    if (input.type === 'file') {
      const watchPath = String(input.config?.path ?? '').trim()
      if (watchPath.length === 0) throw new Error('file trigger requires config.path')
    }
    const trigger: Trigger = {
      id: `trg-${randomUUID()}`,
      name,
      type: input.type,
      workflowId,
      enabled: input.enabled !== false,
      config: { ...(input.config ?? {}) },
      createdAt: Date.now(),
    }
    this.triggers.push(trigger)
    this.persist()
    if (trigger.enabled) this.watch(trigger)
    return { ...trigger, config: { ...trigger.config } }
  }

  remove(id: string): boolean {
    const before = this.triggers.length
    this.triggers = this.triggers.filter((item) => item.id !== id)
    if (this.triggers.length === before) return false
    this.unwatch(id)
    this.persist()
    return true
  }

  setEnabled(id: string, enabled: boolean): Trigger | undefined {
    const trigger = this.triggers.find((item) => item.id === id)
    if (trigger === undefined) return undefined
    trigger.enabled = enabled
    if (enabled) this.watch(trigger)
    else this.unwatch(id)
    this.persist()
    return { ...trigger, config: { ...trigger.config } }
  }

  /** webhook / 手动触发。 */
  async fire(id: string, inputs: Record<string, unknown> = {}): Promise<{ fired: true }> {
    const trigger = this.triggers.find((item) => item.id === id)
    if (trigger === undefined) throw new Error(`trigger not found: ${id}`)
    if (!trigger.enabled) return { fired: true }
    try {
      await this.runner.run(trigger.workflowId, inputs)
    } catch (error) {
      console.error(`[wexora-server] 触发器 ${trigger.name} 执行失败：`, error)
    }
    return { fired: true }
  }

  private subscribeMessage(): void {
    if (this.unsubscribe !== undefined) return
    this.unsubscribe = eventBus.subscribe('mux', (frame) => {
      if (frame.method !== 'session/event') return
      const payload = frame.payload as { type?: string; event?: { type?: string } } | undefined
      if (payload?.type !== 'session/event' || payload.event?.type !== 'turn/end') return
      for (const trigger of this.triggers) {
        if (!trigger.enabled || trigger.type !== 'message') continue
        void this.fire(trigger.id)
      }
    })
  }

  private watch(trigger: Trigger): void {
    if (trigger.type !== 'file' || this.watchers.has(trigger.id)) return
    const watchPath = String(trigger.config.path ?? '')
    if (watchPath.length === 0) return
    try {
      const watcher = fs.watch(watchPath, { persistent: false }, () => {
        const existing = this.debounce.get(trigger.id)
        if (existing !== undefined) clearTimeout(existing)
        this.debounce.set(
          trigger.id,
          setTimeout(() => {
            this.debounce.delete(trigger.id)
            void this.fire(trigger.id)
          }, 1_000),
        )
      })
      watcher.on('error', () => this.unwatch(trigger.id))
      this.watchers.set(trigger.id, watcher)
    } catch (error) {
      console.warn(`[wexora-server] 监听触发器路径失败：${watchPath}`, error)
    }
  }

  private unwatch(id: string): void {
    const watcher = this.watchers.get(id)
    if (watcher !== undefined) {
      watcher.close()
      this.watchers.delete(id)
    }
    const timer = this.debounce.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.debounce.delete(id)
    }
  }
}
