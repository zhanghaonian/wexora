/**
 * 任务中心（P2-7）。
 *
 * 对齐 FastPlan 的 `OnlineTasksView`：
 *   - 跨类型统一视图：会话回合 / 工作流 / 子智能体 / 定时任务 / 作业；
 *   - 游标分页（不按 offset，避免新增任务导致跳页）；
 *   - 取消带 `expectedRevision`，防误杀。
 *
 * 存储：`task_center.json`（最近 500 条）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'

export type TaskKind = 'turn' | 'workflow' | 'subagent' | 'schedule' | 'job' | 'botItem' | 'plan' | 'botItem' | 'plan'
export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface TaskEntry {
  id: string
  kind: TaskKind
  /** 业务侧 id（sessionId / workflowId / jobId / subagentId）。 */
  refId: string
  sessionId?: string
  title: string
  status: TaskStatus
  progress?: number
  error?: string
  /** 每次变更 +1；取消时用于 CAS。 */
  revision: number
  createdAt: number
  updatedAt: number
}

export interface TaskQuery {
  status?: TaskStatus[]
  kind?: TaskKind[]
  sessionId?: string
  /** 游标：上一页最后一条的 createdAt（ms）。 */
  cursor?: number
  limit?: number
}

export interface TaskListView {
  items: TaskEntry[]
  nextCursor?: number
  total: number
}

const MAX_TASKS = 500

export class TaskCenter {
  private readonly file = path.join(ensureDataDir(), 'task_center.json')
  private tasks: TaskEntry[] = []
  private readonly externalSources = new Map<TaskKind, () => TaskEntry[]>()

  constructor() {
    this.load()
  }

  private load(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { tasks?: TaskEntry[] }
      this.tasks = Array.isArray(parsed.tasks) ? parsed.tasks : []
    } catch {
      this.tasks = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ tasks: this.tasks.slice(-MAX_TASKS) }, null, 2), 'task-center')
  }

  /** 新增 / 更新一条任务；同 id 覆盖并递增 revision。 */
  upsert(input: Omit<TaskEntry, 'revision' | 'createdAt' | 'updatedAt'> & { createdAt?: number }): TaskEntry {
    const existing = this.tasks.find((item) => item.id === input.id)
    const now = Date.now()
    if (existing !== undefined) {
      Object.assign(existing, input, { revision: existing.revision + 1, updatedAt: now })
      this.persist()
      return { ...existing }
    }
    const entry: TaskEntry = {
      ...input,
      revision: 1,
      createdAt: input.createdAt ?? now,
      updatedAt: now,
    }
    this.tasks.push(entry)
    if (this.tasks.length > MAX_TASKS) this.tasks = this.tasks.slice(-MAX_TASKS)
    this.persist()
    return { ...entry }
  }

  get(id: string): TaskEntry {
    const entry = this.tasks.find((item) => item.id === id)
    if (entry === undefined) {
      throw new RpcFailure('task-not-found', `task "${id}" not found`, { taskId: id })
    }
    return { ...entry }
  }

  /** A-9：注册外部任务源（如 botItem / plan），只读镜像进统一视图，不写进 task_center.json。 */
  registerSource(kind: TaskKind, provider: () => TaskEntry[]): void {
    this.externalSources.set(kind, provider)
  }

  /** 游标分页：按 createdAt 倒序，`cursor` 是上一页最后一条的 createdAt。 */
  list(query: TaskQuery = {}): TaskListView {
    const limit = Math.max(1, Math.min(200, query.limit ?? 50))
    const status = query.status === undefined ? undefined : new Set(query.status)
    const kinds = query.kind === undefined ? undefined : new Set(query.kind)
    const localIds = new Set(this.tasks.map((item) => item.id))
    const external: TaskEntry[] = []
    for (const [kind, provider] of this.externalSources) {
      if (kinds !== undefined && !kinds.has(kind)) continue
      try {
        for (const item of provider()) {
          if (item !== null && typeof item === 'object' && !localIds.has(item.id)) external.push(item)
        }
      } catch {
        /* 外部源读取失败不阻断本地任务列表 */
      }
    }
    const filtered = [...this.tasks, ...external].filter((item) => {
      if (status !== undefined && !status.has(item.status)) return false
      if (kinds !== undefined && !kinds.has(item.kind)) return false
      if (query.sessionId !== undefined && item.sessionId !== query.sessionId) return false
      return true
    })
    filtered.sort((a, b) => b.createdAt - a.createdAt || b.revision - a.revision)
    const total = filtered.length
    let start = 0
    if (query.cursor !== undefined) {
      const index = filtered.findIndex((item) => item.createdAt < query.cursor!)
      start = index < 0 ? filtered.length : index
    }
    const page = filtered.slice(start, start + limit).map((item) => ({ ...item }))
    const last = page.at(-1)
    return {
      items: page,
      ...(page.length === limit && last !== undefined ? { nextCursor: last.createdAt } : {}),
      total,
    }
  }

  /**
   * 取消任务（CAS）：`expectedRevision` 不匹配时拒绝，避免「取消的是旧任务」。
   * 只允许取消 pending / running。
   */
  cancel(id: string, expectedRevision?: number): {
    cancelled: boolean
    reason?: 'revision-conflict' | 'not-found' | 'not-cancellable'
    task?: TaskEntry
  } {
    const entry = this.tasks.find((item) => item.id === id)
    if (entry === undefined) return { cancelled: false, reason: 'not-found' }
    if (expectedRevision !== undefined && entry.revision !== expectedRevision) {
      return { cancelled: false, reason: 'revision-conflict', task: { ...entry } }
    }
    if (entry.status !== 'pending' && entry.status !== 'running') {
      return { cancelled: false, reason: 'not-cancellable', task: { ...entry } }
    }
    entry.status = 'cancelled'
    entry.revision += 1
    entry.updatedAt = Date.now()
    this.persist()
    return { cancelled: true, task: { ...entry } }
  }

  remove(id: string): boolean {
    const index = this.tasks.findIndex((item) => item.id === id)
    if (index < 0) return false
    this.tasks.splice(index, 1)
    this.persist()
    return true
  }

  /** 清理已完成 / 已失败 / 已取消的旧任务。 */
  prune(keep = 200): { removed: number } {
    const terminal = this.tasks.filter((item) => item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled')
    const removeCount = Math.max(0, terminal.length - keep)
    if (removeCount === 0) return { removed: 0 }
    const removeIds = new Set(terminal.slice(0, removeCount).map((item) => item.id))
    this.tasks = this.tasks.filter((item) => !removeIds.has(item.id))
    this.persist()
    return { removed: removeCount }
  }
}
