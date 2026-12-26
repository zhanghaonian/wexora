/**
 * 单会话消息排队（P1-5）。
 *
 * 语义对齐 FastPlan 的「下一轮排队」：
 *   - 运行中的会话仍允许提交消息；消息经队列受理，当前回合结束后按顺序
 *     逐条启动为**独立回合**；
 *   - 排队消息在进入回合前**不会进入当前模型上下文**；
 *   - 停止 / 失败后队列暂停，需用户显式「继续执行」；
 *   - 持久化到 `session_queue.json`，刷新 / 重启后不丢。
 *
 * 队列项的状态机：
 *   pending --claim--> starting --complete--> done
 *      |                   |
 *      +--remove--> gone   +--fail--> failed
 */
import fs from 'node:fs'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export type QueueItemStatus = 'pending' | 'starting' | 'done' | 'failed'

export interface QueueAttachment {
  id: string
  name: string
  mimeType: string
  size: number
  path: string
}

export interface QueueItem {
  id: string
  sessionId: string
  /** 客户端消息 id，用于去重 / 回执对齐。 */
  requestId: string
  content: string
  attachments?: QueueAttachment[]
  model?: { provider: string; model: string; reasoningEffort?: string }
  status: QueueItemStatus
  createdAt: number
  updatedAt: number
  error?: string
}

export interface QueueView {
  items: QueueItem[]
  paused: boolean
  reason?: string
}

export interface EnqueueInput {
  sessionId: string
  requestId: string
  content: string
  attachments?: QueueAttachment[]
  model?: { provider: string; model: string; reasoningEffort?: string }
}

interface QueueFile {
  items?: QueueItem[]
  paused?: Record<string, { reason?: string; at: number }>
}

let counter = 0

function newQueueId(): string {
  counter += 1
  return `q-${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

export class SessionQueue {
  private items: QueueItem[] = []
  private readonly paused = new Map<string, { reason?: string; at: number }>()
  /**
   * C-6：本次 `load()` 里被从 `starting` 收束回 `pending` 的项（按原队列顺序）。
   * 供 `SessionService` 在构造末尾补发 `session/queue-requeued` 事件，让客户端
   * 知道这条消息「重新排队」而不是重复入队。
   */
  private readonly requeued: QueueItem[] = []

  constructor(private readonly file: string) {
    this.load()
  }

  private load(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as QueueFile
      this.items = Array.isArray(parsed.items) ? parsed.items.filter((item) => item !== null && typeof item === 'object') : []
      // 上次进程在 claim 后、complete/fail 前崩溃时，项会停在 starting：
      // claim 只认 pending，update/remove 也只认 pending，会永久卡死（C-6）。
      // 重启时收束回 pending，让用户可编辑/撤回，也可通过继续派发执行。
      let normalized = false
      for (const item of this.items) {
        if (item.status === 'starting') {
          item.status = 'pending'
          item.updatedAt = Date.now()
          this.requeued.push(item)
          normalized = true
        }
        if (typeof item.requestId !== 'string' || item.requestId.length === 0) {
          item.requestId = item.id
          normalized = true
        }
      }
      if (normalized) this.persist()
      this.paused.clear()
      for (const [sessionId, value] of Object.entries(parsed.paused ?? {})) {
        if (value !== null && typeof value === 'object') {
          this.paused.set(sessionId, { reason: typeof value.reason === 'string' ? value.reason : undefined, at: Date.now() })
        }
      }
    } catch {
      this.items = []
      this.paused.clear()
    }
  }

  private persist(): void {
    const paused: Record<string, { reason?: string; at: number }> = {}
    for (const [sessionId, value] of this.paused) paused[sessionId] = value
    safeAtomicWriteFileSync(this.file, JSON.stringify({ items: this.items, paused }), 'session-queue')
  }

  /** 入队；返回队列位置（1 起）。 */
  enqueue(input: EnqueueInput): { item: QueueItem; position: number } {
    const now = Date.now()
    const item: QueueItem = {
      id: newQueueId(),
      sessionId: input.sessionId,
      requestId: input.requestId,
      content: input.content,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.model === undefined ? {} : { model: input.model }),
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    }
    this.items.push(item)
    this.persist()
    return { item, position: this.pending(sessionIdOf(item)).length }
  }

  private pending(sessionId: string): QueueItem[] {
    return this.items.filter((item) => item.sessionId === sessionId && item.status === 'pending')
  }

  /** 会话队列视图（只回 pending / starting，按队列顺序）。 */
  list(sessionId: string): QueueView {
    const pause = this.paused.get(sessionId)
    return {
      items: this.items.filter(
        (item) => item.sessionId === sessionId && (item.status === 'pending' || item.status === 'starting'),
      ),
      paused: pause !== undefined,
      ...(pause?.reason === undefined ? {} : { reason: pause.reason }),
    }
  }

  /** 编辑尚未领取的项（content / attachments / model）。 */
  update(sessionId: string, id: string, patch: Partial<Pick<QueueItem, 'content' | 'attachments' | 'model'>>): QueueItem | undefined {
    const item = this.items.find((row) => row.id === id && row.sessionId === sessionId && row.status === 'pending')
    if (item === undefined) return undefined
    if (patch.content !== undefined) item.content = patch.content
    if (patch.attachments !== undefined) item.attachments = patch.attachments
    if (patch.model !== undefined) item.model = patch.model
    item.updatedAt = Date.now()
    this.persist()
    return item
  }

  /** 撤回尚未领取的项。 */
  remove(sessionId: string, id: string, options?: { allowStarting?: boolean }): boolean {
    const item = this.items.find((row) => row.id === id && row.sessionId === sessionId)
    if (item === undefined) return false
    if (item.status !== 'pending') {
      // C-6：`starting` 正常由在途回合收尾时 complete/fail 收束。仅当会话当前
      // 没有 in-flight 回合（即这个 starting 不可能再被收束）时才允许撤回，
      // 避免「看得见、动不了」的孤儿项。
      if (!(item.status === 'starting' && options?.allowStarting === true)) return false
    }
    const index = this.items.indexOf(item)
    this.items.splice(index, 1)
    this.persist()
    return true
  }

  /** 按给定 id 顺序重排（只动 pending 项）。 */
  reorder(sessionId: string, ids: readonly string[]): QueueView {
    const order = new Map(ids.map((id, index) => [id, index]))
    const pending = this.pending(sessionId)
    pending.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    // 把重排后的 pending 按新顺序放回 items 的尾部，保持 done/failed 的相对顺序。
    const others = this.items.filter((item) => !(item.sessionId === sessionId && item.status === 'pending'))
    this.items = [...others, ...pending]
    this.persist()
    return this.list(sessionId)
  }

  /** 暂停派发（停止 / 失败后）。 */
  pause(sessionId: string, reason?: string): void {
    this.paused.set(sessionId, { reason, at: Date.now() })
    this.persist()
  }

  /** 恢复派发。 */
  resume(sessionId: string): QueueView {
    this.paused.delete(sessionId)
    this.persist()
    return this.list(sessionId)
  }

  isPaused(sessionId: string): boolean {
    return this.paused.has(sessionId)
  }

  /** C-6：本次启动被收束回 pending 的项（构造后读一次，用于补发事件）。 */
  takeRequeued(): QueueItem[] {
    return this.requeued.splice(0, this.requeued.length)
  }

  /** C-6：当前有 pending 项的会话集合（启动恢复时逐个补派发）。 */
  pendingSessionIds(): string[] {
    return [...new Set(this.items.filter((item) => item.status === 'pending').map((item) => item.sessionId))]
  }

  /** 领取队首 pending 项（标记 starting）。 */
  claim(sessionId: string): QueueItem | undefined {
    if (this.paused.has(sessionId)) return undefined
    const item = this.pending(sessionId)[0]
    if (item === undefined) return undefined
    item.status = 'starting'
    item.updatedAt = Date.now()
    this.persist()
    return item
  }

  complete(sessionId: string, id: string): void {
    const item = this.items.find((row) => row.id === id && row.sessionId === sessionId)
    if (item === undefined) return
    item.status = 'done'
    item.updatedAt = Date.now()
    this.persist()
  }

  fail(sessionId: string, id: string, error: string): void {
    const item = this.items.find((row) => row.id === id && row.sessionId === sessionId)
    if (item === undefined) return
    item.status = 'failed'
    item.error = error
    item.updatedAt = Date.now()
    this.persist()
  }

  /** 清理已完成 / 已失败的项（保留 pending / starting）。 */
  prune(sessionId: string): void {
    this.items = this.items.filter(
      (item) => item.sessionId !== sessionId || item.status === 'pending' || item.status === 'starting',
    )
    this.persist()
  }
}

function sessionIdOf(item: QueueItem): string {
  return item.sessionId
}
