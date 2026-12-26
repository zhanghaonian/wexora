/**
 * todo 域（框架对齐）：`@deepseek-ai/dsh-tool-todo` 的 `todo_write` 工具 +
 * `todos` 会话投影单元。
 *
 * 与 Wexora 自有的 `services/tasks.ts`（task.* 词汇、带依赖 / 逐条 CRUD）
 * 是两套独立的东西：本文件只复刻框架的「整表替换 + `todos` 投影」，
 * 前端官方 ui-conversation 的 `useProjection("todos")` 直接消费它。
 *
 * 语义（以 dsh-tool-todo 的 lib/index.js / lib/types/*.d.ts 为准）：
 *   - 工具 `todo_write`：参数 `todos: [{ content, status }]`，整表替换；
 *     每次调用追加一条 `todo/write` 会话事件（data 为完整快照 `{ todos }`）；
 *   - 校验：拒绝非数组、非对象条目、空 content、重复 content、
 *     `content` / `status` 之外的键、非法 status；
 *   - 成功结果：`{ todos, counts: { pending, inProgress, completed } }`，
 *     模型可见文本 `Updated todo list: <p> pending, <a> in progress, <c> completed.`；
 *   - 投影键 `todos`：值是**整表数组** `TodoItem[] | null`（首次写入前 /
 *     每个 `turn/start` 后清为 `null`；`turn/end` 保留），**不是** `{todos, counts}`
 *     ——后者是工具输出，不是投影值；
 *   - `turn/start` 清为 null，`turn/end` 保留（当前有效计划）。
 *
 * 单一所有者：列表属于调用工具的 agent 会话，无 sessionId 就拒绝
 * （框架：`todo_write requires an owning agent session`）。
 *
 * 接线（index.ts，本文件只提供函数）：
 *   - `registry.register(TODO_TOOL)`（register 内部会 `allowTool('todo_write'`）；
 *   - `setTodoSessionEventSink((sid, type, data) => sessions.appendExternal(sid, type, data))`；
 *   - 跑回合前用 `runWithTodoSession(sessionId, () => registry.run(name, args))`
 *     包住工具执行，或在 args 里注入 `sessionId`；
 *   - 发 `turn/start` 后调用 `todoService.clearOnTurnStart(sessionId)`。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import path from 'node:path'
import { eventBus } from './events.js'
import { sessionProjections } from './sessionProjections.js'
import { ensureDataDir } from '../store/paths.js'
import { migrateFile, withSchemaVersion } from '../store/schema.js'
import { startStateSync } from './state-persist.js'
import type { ToolDefinition, ToolResult } from '../tools/registry.js'

// ------------------------------------------------------------------ 词汇

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

/** 合法 status（运行期集合，输入收窄用）。 */
export const TODO_STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed']

/** 投影键名。 */
export const TODO_PROJECTION_KEY = 'todos'
/** 会话事件名。 */
export const TODO_WRITE_EVENT = 'todo/write'

// ------------------------------------------------------------------ 类型

export interface TodoItem {
  content: string
  status: TodoStatus
}

export interface TodoCounts {
  pending: number
  inProgress: number
  completed: number
}

/** 工具成功结果（框架规范结果，也是 ToolResult.output）。 */
export interface TodoWriteResult {
  todos: TodoItem[]
  counts: TodoCounts
}

/** `todo/write` 事件载荷。 */
export interface TodoWriteData {
  todos: TodoItem[]
}

/** `todos` 投影值：整表或 null。 */
export type TodoProjection = TodoItem[] | null

/** 会话事件（与 SessionService 的 SessionEvent 同形）。 */
export interface TodoSessionEvent {
  type: string
  seq: number
  time: number
  data: unknown
}

// ------------------------------------------------------------------ 描述

const DESCRIPTION_HEAD =
  '参数必须包含 todos 数组，例如 {"todos":[{"content":"第一步","status":"pending"}]}；只传 {} 会被拒绝。' +
  'Record and update a structured task list for the current work. Send the ENTIRE list every call — it REPLACES the previous list (there are no partial updates, no per-item edits). Use it to plan multi-step work and show progress: add one todo per concrete step before you start. '
const DESCRIPTION_PARALLEL =
  'Mark every todo being actively worked on `in_progress` — several at once when work genuinely runs in parallel (e.g. concurrent subagents or background commands), one for sequential work; while work remains, at least one task should be `in_progress`. '
const DESCRIPTION_SINGLE =
  'Keep AT MOST ONE todo `in_progress` at a time; while work remains, exactly one active task should be `in_progress`. '
const DESCRIPTION_TAIL =
  'Mark a todo `completed` the moment it is done (do not batch completions), and allow no `in_progress` item only once all work is complete. Skip the list for trivial single-step tasks. Statuses: `pending` (not started), `in_progress` (being worked on now), `completed` (finished).'

function describe(allowParallel: boolean): string {
  return DESCRIPTION_HEAD + (allowParallel ? DESCRIPTION_PARALLEL : DESCRIPTION_SINGLE) + DESCRIPTION_TAIL
}

// ------------------------------------------------------------------ 错误

/** 输入校验失败（框架的工具级校验错误，消息与框架对齐，不含 `Error: ` 前缀）。 */
export class TodoValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TodoValidationError'
  }
}

function todoFailure(message: string): ToolResult {
  // 框架的模型可见失败文本统一带 `Error: ` 前缀。
  const text = message.startsWith('Error:') ? message : `Error: ${message}`
  return {
    content: text,
    output: { error: 'INVALID_ARGUMENTS', message: text },
    isError: true,
    error: { code: 'INVALID_ARGUMENTS', message: text },
  }
}

// ------------------------------------------------------------------ 状态

/** 部署策略：是否允许多个 todo 同时 in_progress（Wexora 有子智能体，默认允许）。 */
let allowParallelInProgress = true

/** 设置是否允许多个 in_progress（框架的 `Config.allowParallelInProgress`）。 */
export function setTodoParallelPolicy(allowParallel: boolean): void {
  allowParallelInProgress = allowParallel
}

export function todoParallelPolicy(): boolean {
  return allowParallelInProgress
}

/** 会话当前有效清单（投影的真源）；undefined/null 都表示无清单。 */
const boards = new Map<string, TodoItem[] | null>()

// P4-4：落盘。`turn/start` 会清空清单，所以恢复的是「上一轮结束时的清单」，
// 与重启前用户看到的状态一致。
const TODOS_FILE = path.join(ensureDataDir(), 'todos.json')
const todosMigration = migrateFile(TODOS_FILE, [], () => ({ boards: {} }))
for (const [sessionId, list] of Object.entries(
  (todosMigration.data.boards ?? {}) as Record<string, TodoItem[] | null>,
)) {
  boards.set(sessionId, Array.isArray(list) ? list : null)
}
startStateSync(TODOS_FILE, () => withSchemaVersion({ boards: Object.fromEntries(boards) }))
/** 本域事件日志：审计 / 重放用。 */
const eventLogs = new Map<string, TodoSessionEvent[]>()
/**
 * 投影帧水位：客户端 ProjectionValueStore 只接受 `seq` 更大的帧，且
 * `turn/start` 清空不会新增事件，所以这里用独立单调计数保证每次投影帧
 * （写入 / 清空）都比上一帧新。框架的投影 seq 是单元水位，语义一致。
 */
const projectionWatermarks = new Map<string, number>()
const lastEventSeqBySession = new Map<string, number>()

function nextProjectionSeq(sessionId: string): number {
  const base = Math.max(projectionWatermarks.get(sessionId) ?? 0, sessionProjections.seqOf(TODO_PROJECTION_KEY, sessionId))
  const next = Math.max(base + 1, lastEventSeqBySession.get(sessionId) ?? 0)
  projectionWatermarks.set(sessionId, next)
  return next
}

/**
 * 会话事件落库口：`todo/write` 除了发 mux 帧与投影，还要进会话自己的事件流，
 * 否则 `session.history` / 重放开度看不到。由 index.ts 注入
 * （`SessionService.appendExternal`）。
 */
type TodoSessionEventSink = (sessionId: string, type: string, data: unknown) => unknown

let sessionEventSink: TodoSessionEventSink | undefined

export function setTodoSessionEventSink(sink: TodoSessionEventSink | undefined): void {
  sessionEventSink = sink
}

/**
 * 当前会话上下文（AsyncLocalStorage）：工具 run 只收 args，拿不到 sessionId，
 * 由主会话在跑回合 / 调工具时用本函数包住，tool 内即可解析出所属会话。
 * 也可改用 `args.sessionId`（主会话注入）——两条路都行，优先 args。
 */
const todoSessionStorage = new AsyncLocalStorage<string | undefined>()

export function runWithTodoSession<T>(sessionId: string, fn: () => T): T {
  return todoSessionStorage.run(sessionId, fn)
}

function currentTodoSession(): string | undefined {
  const stored = todoSessionStorage.getStore()
  if (typeof stored === 'string' && stored.trim().length > 0) return stored
  return undefined
}

function eventLog(sessionId: string): TodoSessionEvent[] {
  let log = eventLogs.get(sessionId)
  if (log === undefined) {
    log = []
    eventLogs.set(sessionId, log)
  }
  return log
}

function requireSession(sessionId: string): string {
  if (sessionId.trim().length === 0) {
    throw new TodoValidationError('sessionId is required')
  }
  return sessionId
}

function append(sessionId: string, type: string, data: unknown): TodoSessionEvent {
  // 先落会话事件流：`SessionService.appendExternal` 会返回带真实 seq 的
  // SessionEvent。客户端 live 路径按 seq 去重（<= 窗口尾即丢弃），所以 mux
  // 事件帧优先复用真实 seq，保证实时下行不被丢；未接线时才退回本域 seq。
  let seq = (eventLogs.get(sessionId)?.length ?? 0) + 1
  let time = Date.now()
  try {
    const sunk: unknown = sessionEventSink?.(sessionId, type, data)
    if (typeof sunk === 'object' && sunk !== null) {
      const record = sunk as Record<string, unknown>
      if (typeof record.seq === 'number') seq = record.seq
      if (typeof record.time === 'number') time = record.time
    }
  } catch {
    /* 会话可能已不存在；审计事件仍留在本域事件日志里 */
  }
  lastEventSeqBySession.set(sessionId, seq)
  const log = eventLog(sessionId)
  const event: TodoSessionEvent = { type, seq, time, data }
  log.push(event)
  // 事件帧与投影帧同一条 mux 流；帧载荷必须是完整 MuxFrame。
  eventBus.publishMux('session/event', { type: 'session/event', sessionId, event })
  return event
}

function publishProjection(sessionId: string): void {
  sessionProjections.publishExternal(TODO_PROJECTION_KEY, sessionId, todoService.projection(sessionId), nextProjectionSeq(sessionId))
}

// ------------------------------------------------------------------ 校验

/**
 * 把模型入参整成规范 `TodoItem[]`：trim 后的非空唯一 content + 合法 status，
 * 且只接受 `content` / `status` 两个键。`allowParallel=false` 时最多一个
 * in_progress。抛 `TodoValidationError`（消息与框架对齐）。
 */
export function toTodoList(raw: unknown, allowParallel: boolean = allowParallelInProgress): TodoItem[] {
  if (!Array.isArray(raw)) {
    throw new TodoValidationError('invalid todos: `todos` must be an array')
  }
  const todos: TodoItem[] = []
  const seen = new Set<string>()
  let active = 0
  for (let index = 0; index < raw.length; index += 1) {
    const item: unknown = raw[index]
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new TodoValidationError(`invalid todo: entry ${index} must be an object`)
    }
    const record = item as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (key !== 'content' && key !== 'status') {
        throw new TodoValidationError(
          `invalid todo: unknown key ${JSON.stringify(key)} (only "content" and "status" are allowed)`,
        )
      }
    }
    const content = record.content
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new TodoValidationError('invalid todo: `content` must be a non-empty string')
    }
    const trimmed = content.trim()
    if (seen.has(trimmed)) {
      throw new TodoValidationError(`invalid todos: duplicate content ${JSON.stringify(trimmed)}`)
    }
    seen.add(trimmed)
    const status: unknown = record.status
    if (typeof status !== 'string' || !TODO_STATUSES.includes(status as TodoStatus)) {
      throw new TodoValidationError(
        `invalid todo: \`status\` must be one of ${TODO_STATUSES.map((value) => JSON.stringify(value)).join(' | ')}`,
      )
    }
    if (status === 'in_progress') active += 1
    todos.push({ content: trimmed, status: status as TodoStatus })
  }
  if (!allowParallel && active > 1) {
    throw new TodoValidationError(`invalid todos: at most one task may be in_progress (got ${active})`)
  }
  return todos
}

function countTodos(todos: readonly TodoItem[]): TodoCounts {
  let pending = 0
  let inProgress = 0
  let completed = 0
  for (const todo of todos) {
    if (todo.status === 'pending') pending += 1
    else if (todo.status === 'in_progress') inProgress += 1
    else completed += 1
  }
  return { pending, inProgress, completed }
}

function cloneList(todos: readonly TodoItem[]): TodoItem[] {
  return todos.map((todo) => ({ content: todo.content, status: todo.status }))
}

// ------------------------------------------------------------------ 服务

export class TodoService {
  /** 当前 `todos` 投影值（无清单为 null）。 */
  projection(sessionId: string): TodoProjection {
    const board = boards.get(sessionId)
    return board === undefined || board === null ? null : cloneList(board)
  }

  /** 本域事件日志（审计 / 重放用）。 */
  events(sessionId: string): TodoSessionEvent[] {
    return [...(eventLogs.get(sessionId) ?? [])]
  }

  /**
   * 整表替换：校验 → 落 `todo/write` 事件（mux + 会话事件流）→ 推 `todos` 投影
   * → 返回框架规范结果 `{ todos, counts }`。
   */
  write(sessionId: string, todos: unknown): TodoWriteResult {
    const id = requireSession(sessionId)
    const list = toTodoList(todos, allowParallelInProgress)
    boards.set(id, cloneList(list))
    append(id, TODO_WRITE_EVENT, { todos: cloneList(list) } satisfies TodoWriteData)
    publishProjection(id)
    return { todos: cloneList(list), counts: countTodos(list) }
  }

  /**
   * `turn/start` 时清掉客户端投影（发一帧 `todos` 投影 `null`）。
   * 不追加事件：`turn/start` 由 SessionService 自己发；客户端投影存储是
   * 帧驱动的，这里必须主动推 null，前端任务板才会在新一轮收起。
   *
   * P1-24：只清投影，不清内部看板。跨轮 todo 进度要能被「任务没做完
   * 自动续跑」看到，否则上一轮留下的未完成项永远触发不了续跑。
   */
  clearOnTurnStart(sessionId: string): void {
    const id = requireSession(sessionId)
    sessionProjections.publishExternal(TODO_PROJECTION_KEY, id, null, nextProjectionSeq(id))
  }
}

/** 模块级单例（registry / index 直接用）。 */
export const todoService = new TodoService()

// ------------------------------------------------------------------ 工具

function resolveSessionId(args: Record<string, unknown>): string | undefined {
  for (const key of ['sessionId', '_sessionId']) {
    const value: unknown = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return currentTodoSession()
}

function renderResult(result: TodoWriteResult): string {
  const { pending, inProgress, completed } = result.counts
  return `Updated todo list: ${pending} pending, ${inProgress} in progress, ${completed} completed.`
}

/**
 * 框架的 `todo_write` 工具。`run` 只收 args，sessionId 依次取
 * `args.sessionId` → `args._sessionId` → `runWithTodoSession` 上下文。
 */
export const TODO_TOOL: ToolDefinition = {
  name: 'todo_write',
  description: describe(allowParallelInProgress),
  inputSchema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description: 'The COMPLETE task list, replacing any previous list.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            content: { type: 'string', description: 'What the task is — a short imperative line.' },
            status: {
              type: 'string',
              enum: [...TODO_STATUSES],
              description: 'pending (not started) | in_progress (now) | completed (done).',
            },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  run: async (args: Record<string, unknown>): Promise<ToolResult> => {
    const sessionId = resolveSessionId(args)
    if (sessionId === undefined) {
      return todoFailure('todo_write requires an owning agent session')
    }
    // 防御：即使上层的 schema 校验被绕过（旧构建 / 直接调用），也要给出
    // 可理解的错误，而不是 `Cannot read properties of undefined`。
    if (!Array.isArray(args.todos)) {
      return todoFailure(
        'invalid todos: `todos` must be an array, e.g. [{"content":"第一步","status":"pending"}]',
      )
    }
    try {
      const result = todoService.write(sessionId, args.todos)
      return { output: result, content: renderResult(result) }
    } catch (error) {
      if (error instanceof TodoValidationError) return todoFailure(error.message)
      const message = error instanceof Error ? error.message : String(error)
      return todoFailure(message)
    }
  },
}
