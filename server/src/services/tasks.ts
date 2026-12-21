/**
 * task 域（Wexora 扩展）：任务板。
 *
 * 框架的 `dsh-tool-todo` 是「整表替换 + `todos` 投影」（只有 content + status，
 * 没有依赖）。Wexora 的任务板要多两样：依赖（dependsOn）与逐条 CRUD，所以自带词汇：
 *
 *   会话事件（`session/event` 帧，event.type）：
 *     task/created · task/updated · task/removed · task/status · task/reordered
 *   投影：`tasks` 单元，值 `TaskItem[]`（无任务时 `[]`）。
 *
 * 状态：pending / in_progress / completed / blocked。
 * 依赖：同会话内其它任务 id；被依赖项未完成时不能开工（in_progress），
 *       依赖被删时自动清掉悬空引用。
 */
import { randomUUID } from 'node:crypto'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'blocked'

export interface TaskItem {
  id: string
  sessionId: string
  /** 任务内容（祈使句）。 */
  content: string
  status: TaskStatus
  /** 依赖的其它任务 id。 */
  dependsOn: string[]
  /** 备注（可选）。 */
  note?: string
  createdAt: number
  updatedAt: number
}

/** task 事件载荷。 */
export interface TaskEventData {
  taskId: string
  content?: string
  status?: TaskStatus
  dependsOn?: string[]
  note?: string
  removed?: boolean
  /** task/reordered 时的完整顺序。 */
  order?: string[]
}

/** 会话事件（与 SessionService 的 SessionEvent 同形）。 */
export interface TaskSessionEvent {
  type: string
  seq: number
  time: number
  data: unknown
  sourceEventSeqs?: number[]
  surfaceOp?: 'append' | 'replace'
  ignorable?: true
}

const boards = new Map<string, TaskItem[]>()
const eventLogs = new Map<string, TaskSessionEvent[]>()

function requireSession(sessionId: string): string {
  if (sessionId.trim().length === 0) {
    throw new RpcFailure('bad-request', 'sessionId is required', { issues: ['sessionId is required'] })
  }
  return sessionId
}

function board(sessionId: string): TaskItem[] {
  let rows = boards.get(sessionId)
  if (rows === undefined) {
    rows = []
    boards.set(sessionId, rows)
  }
  return rows
}

function eventLog(sessionId: string): TaskSessionEvent[] {
  let log = eventLogs.get(sessionId)
  if (log === undefined) {
    log = []
    eventLogs.set(sessionId, log)
  }
  return log
}

function append(sessionId: string, type: string, data: TaskEventData): TaskSessionEvent {
  const log = eventLog(sessionId)
  const event: TaskSessionEvent = { type, seq: log.length + 1, time: Date.now(), data }
  log.push(event)
  // 事件帧与投影帧同一条 mux 流；帧载荷必须是完整 MuxFrame。
  eventBus.publishMux('session/event', { type: 'session/event', sessionId, event })
  publishProjection(sessionId)
  return event
}

/** 推一帧 `session/projection`（key=`tasks`）。 */
function publishProjection(sessionId: string): void {
  const seq = eventLog(sessionId).length
  eventBus.publishMux('session/projection', {
    type: 'session/projection',
    sessionId,
    key: 'tasks',
    value: board(sessionId).map((item) => ({ ...item, dependsOn: [...item.dependsOn] })),
    seq,
  })
}

const TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress', 'completed', 'blocked']

function requireStatus(value: unknown): TaskStatus {
  if (typeof value !== 'string' || !TASK_STATUSES.includes(value as TaskStatus)) {
    throw new RpcFailure('bad-request', `task status must be one of ${TASK_STATUSES.join(' | ')}`, {
      issues: [`task status must be one of ${TASK_STATUSES.join(' | ')}`],
    })
  }
  return value as TaskStatus
}

function requireContent(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcFailure('bad-request', 'task content must be a non-empty string', { issues: ['task content must be a non-empty string'] })
  }
  return value.trim()
}

// ------------------------------------------------------------------ 服务

export class TaskService {
  // -------------------------------------------------------------- 投影/事件

  projection(sessionId: string): TaskItem[] {
    return board(sessionId).map((item) => ({ ...item, dependsOn: [...item.dependsOn] }))
  }

  events(sessionId: string): TaskSessionEvent[] {
    return [...eventLog(sessionId)]
  }

  // -------------------------------------------------------------- CRUD

  create(
    sessionId: string,
    content: string,
    options: { status?: TaskStatus; dependsOn?: string[]; note?: string } = {},
  ): { task: TaskItem } {
    const id = requireSession(sessionId)
    const rows = board(id)
    const body = requireContent(content)
    const deps = resolveDependencies(options.dependsOn ?? [], rows, undefined)
    const now = Date.now()
    const status = options.status === undefined ? 'pending' : requireStatus(options.status)
    const task: TaskItem = {
      id: `task-${randomUUID()}`,
      sessionId: id,
      content: body,
      status,
      dependsOn: deps,
      ...(options.note === undefined || options.note.trim().length === 0 ? {} : { note: options.note.trim() }),
      createdAt: now,
      updatedAt: now,
    }
    rows.push(task)
    append(id, 'task/created', {
      taskId: task.id,
      content: task.content,
      status: task.status,
      dependsOn: [...task.dependsOn],
      ...(task.note === undefined ? {} : { note: task.note }),
    })
    return { task: { ...task, dependsOn: [...task.dependsOn] } }
  }

  update(
    sessionId: string,
    taskId: string,
    patch: { content?: string; status?: TaskStatus; dependsOn?: string[]; note?: string },
  ): { task: TaskItem } {
    const id = requireSession(sessionId)
    const rows = board(id)
    const task = rows.find((row) => row.id === taskId)
    if (task === undefined) {
      throw new RpcFailure('bad-request', `task "${taskId}" not found`, { issues: [`task "${taskId}" not found`] })
    }
    if (patch.content !== undefined) task.content = requireContent(patch.content)
    if (patch.dependsOn !== undefined) task.dependsOn = resolveDependencies(patch.dependsOn, rows, task.id)
    if (patch.status !== undefined) {
      const next = requireStatus(patch.status)
      // 依赖未完成的任务不能开工（真宿主的 todo 没有依赖，这是 Wexora 的扩展约束）。
      if (next === 'in_progress') assertDependenciesSatisfied(task, rows, task.dependsOn)
      task.status = next
    }
    if (patch.note !== undefined) task.note = patch.note.trim().length > 0 ? patch.note.trim() : undefined
    task.updatedAt = Date.now()
    append(id, 'task/updated', {
      taskId: task.id,
      content: task.content,
      status: task.status,
      dependsOn: [...task.dependsOn],
      ...(task.note === undefined ? {} : { note: task.note }),
    })
    return { task: { ...task, dependsOn: [...task.dependsOn] } }
  }

  setStatus(sessionId: string, taskId: string, status: TaskStatus): { task: TaskItem } {
    return this.update(sessionId, taskId, { status })
  }

  remove(sessionId: string, taskId: string): { removed: true } {
    const id = requireSession(sessionId)
    const rows = board(id)
    const index = rows.findIndex((row) => row.id === taskId)
    if (index < 0) {
      throw new RpcFailure('bad-request', `task "${taskId}" not found`, { issues: [`task "${taskId}" not found`] })
    }
    rows.splice(index, 1)
    // 依赖被删任务的其它任务要清掉悬空引用。
    for (const row of rows) row.dependsOn = row.dependsOn.filter((dep) => dep !== taskId)
    append(id, 'task/removed', { taskId, removed: true })
    return { removed: true }
  }

  /** 整表替换（与框架的 `todo/write` 同语义：每次调用都是完整清单）。 */
  replace(
    sessionId: string,
    items: Array<{ id?: string; content: string; status?: TaskStatus; dependsOn?: string[]; note?: string }>,
  ): { tasks: TaskItem[] } {
    const id = requireSession(sessionId)
    const rows = board(id)
    const kept = new Map<string, TaskItem>()
    for (const item of rows) kept.set(item.id, item)
    const next: TaskItem[] = []
    for (const raw of items) {
      const body = requireContent(raw.content)
      const existing = raw.id === undefined ? undefined : kept.get(raw.id)
      const status = raw.status === undefined ? existing?.status ?? 'pending' : requireStatus(raw.status)
      const task: TaskItem = existing ?? {
        id: `task-${randomUUID()}`,
        sessionId: id,
        content: body,
        status,
        dependsOn: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      task.content = body
      task.status = status
      // 依赖先原样记下：整张表的 id 要等这一遍扫完才全知道，
      // 在这里校验会把「依赖排在后面的任务」误判成未知 id。
      if (raw.dependsOn !== undefined) task.dependsOn = raw.dependsOn.map((entry) => String(entry))
      task.note = raw.note === undefined || raw.note.trim().length === 0 ? undefined : raw.note.trim()
      task.updatedAt = Date.now()
      next.push(task)
    }
    // 依赖指向已不存在的任务 / 自己时丢弃（整表替换后可能悬空）。
    const ids = new Set(next.map((item) => item.id))
    for (const item of next) {
      item.dependsOn = [...new Set(item.dependsOn)].filter((dep) => dep !== item.id && ids.has(dep))
    }
    boards.set(id, next)
    append(id, 'task/reordered', { taskId: '*', order: next.map((item) => item.id) })
    return { tasks: this.projection(id) }
  }

  /** 把一块任务板整体挂到会话上（投影帧 + 事件）。 */
  attach(sessionId: string, tasks: TaskItem[]): { tasks: TaskItem[] } {
    const id = requireSession(sessionId)
    boards.set(id, tasks.map((item) => ({ ...item, sessionId: id, dependsOn: [...item.dependsOn] })))
    publishProjection(id)
    return { tasks: this.projection(id) }
  }
}

// ------------------------------------------------------------------ 内部

function resolveDependencies(value: unknown, rows: TaskItem[], selfId: string | undefined): string[] {
  if (!Array.isArray(value)) {
    throw new RpcFailure('bad-request', 'task dependsOn must be an array of task ids', { issues: ['task dependsOn must be an array of task ids'] })
  }
  const ids = value.map((entry) => String(entry))
  if (selfId !== undefined && ids.includes(selfId)) {
    throw new RpcFailure('bad-request', 'task cannot depend on itself', { issues: ['task cannot depend on itself'] })
  }
  const known = new Set(rows.map((row) => row.id))
  for (const id of ids) {
    if (!known.has(id)) {
      throw new RpcFailure('bad-request', `task depends on unknown task "${id}"`, { issues: [`task depends on unknown task "${id}"`] })
    }
  }
  return [...new Set(ids)]
}

/** 依赖未全部 completed 时不能开工。 */
function assertDependenciesSatisfied(task: TaskItem, rows: TaskItem[], deps: string[]): void {
  if (deps.length === 0) return
  const byId = new Map(rows.map((row) => [row.id, row]))
  const blocking = deps.map((dep) => byId.get(dep)).filter((row) => row !== undefined && row.status !== 'completed')
  if (blocking.length > 0) {
    throw new RpcFailure('bad-request', `task "${task.id}" has unfinished dependencies: ${blocking.map((row) => row!.id).join(', ')}`, {
      issues: [`task "${task.id}" has unfinished dependencies`],
    })
  }
}
