/**
 * 「本对话大纲」右栏页的纯逻辑（不依赖 DOM / React / CSS，便于 node 单测）。
 *
 * 数据源：
 *   - 时间线：`session.history` 的 `turn/start` 与 `user/message` 事件；
 *   - Todo 进度：`session.projections` 的 `todos`（兼容 `todo/write` 事件回放）；
 *   - Goal 目标：`session.projections` 的 `goal`。
 */

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface OutlineItem {
  seq: number
  time: number
  messageId: string
  /** 所属轮次（取前方最近的 `turn/start` 的 `data.turn`）。 */
  turn: number
  /** 压缩空白后的单行文本。 */
  text: string
  /** 目标自动续跑 / 非直接输入来源（显示「自动」小标）。 */
  auto: boolean
}

export interface TodoSummaryItem {
  content: string
  status: TodoStatus
}

export interface TodoProgressInfo {
  total: number
  completed: number
  inProgress: number
  pending: number
  percent: number
  items: TodoSummaryItem[]
}

export interface GoalSummaryInfo {
  objective: string
  phase: string
  roundsStarted: number
}

interface EventLike {
  type?: string
  seq?: number
  time?: number
  surfaceOp?: string
  data?: Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
}

function unwrapEvent(entry: unknown): EventLike | undefined {
  const outer = asRecord(entry)
  if (outer === undefined) return undefined
  return (asRecord(outer.event) ?? (outer as EventLike)) as EventLike
}

/** 从 `user/message.data.content` 提取纯文本（兼容 string 与 content blocks）。 */
export function extractUserText(content: unknown): string {
  if (typeof content === 'string') return collapseWhitespace(content)
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  let hasNonText = false
  for (const block of content) {
    if (typeof block === 'string') {
      texts.push(block)
      continue
    }
    const rec = asRecord(block)
    if (rec === undefined) continue
    if (typeof rec.text === 'string' && rec.text.length > 0) {
      texts.push(rec.text)
    } else if (rec.type !== undefined) {
      hasNonText = true
    }
  }
  const text = collapseWhitespace(texts.join(' '))
  if (text.length === 0 && hasNonText) return '[图片 / 附件]'
  return text
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 从完整或增量事件流构建用户提问时间线（跳过 replace 压缩面与非内容项）。 */
export function buildOutlineItemsFromEvents(entries: unknown, initialTurn = 1): OutlineItem[] {
  if (!Array.isArray(entries)) return []
  let currentTurn = initialTurn
  const out: OutlineItem[] = []
  for (const entry of entries) {
    const event = unwrapEvent(entry)
    if (event === undefined || typeof event.type !== 'string') continue
    const data = asRecord(event.data) ?? {}
    if (event.type === 'turn/start') {
      if (typeof data.turn === 'number' && Number.isFinite(data.turn)) currentTurn = data.turn
      continue
    }
    if (event.type !== 'user/message') continue
    if (event.surfaceOp === 'replace') continue
    const sourceKind = asRecord(data.source)?.kind
    // 非用户直接输入的插件上下文（如记忆注入）不进提问大纲；Goal 自动续跑保留并标「自动」。
    const text = extractUserText(data.content)
    if (text.length === 0) continue
    const autoGoal = text.startsWith('继续完成目标：')
    if (sourceKind !== undefined && sourceKind !== 'user' && !autoGoal) continue
    const seq = typeof event.seq === 'number' ? event.seq : 0
    out.push({
      seq,
      time: typeof event.time === 'number' ? event.time : 0,
      messageId: typeof data.id === 'string' ? data.id : `seq:${seq}`,
      turn: currentTurn,
      text,
      auto: autoGoal,
    })
  }
  return out
}

/** 从事件流提取最近一次 `todo/write` 的列表（首次加载快速兜底，之后以投影为准）。 */
export function extractLatestTodoWrite(entries: unknown): unknown {
  if (!Array.isArray(entries)) return undefined
  let found: unknown
  for (const entry of entries) {
    const event = unwrapEvent(entry)
    if (event?.type === 'todo/write') {
      const todos = asRecord(event.data)?.todos
      if (todos !== undefined) found = todos
    }
  }
  return found
}

/** 增量合并：按 seq 去重覆盖并升序排列，返回最新游标 lastSeq。 */
export function mergeOutlineItems(
  prev: readonly OutlineItem[],
  incoming: readonly OutlineItem[],
): { items: OutlineItem[]; lastSeq: number } {
  const bySeq = new Map<number, OutlineItem>()
  let lastSeq = 0
  for (const item of prev) {
    bySeq.set(item.seq, item)
    if (item.seq > lastSeq) lastSeq = item.seq
  }
  for (const item of incoming) {
    bySeq.set(item.seq, item)
    if (item.seq > lastSeq) lastSeq = item.seq
  }
  const items = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  return { items, lastSeq }
}

/** 把投影值或 todo/write 负载规整为进度统计。 */
export function computeTodoProgress(raw: unknown): TodoProgressInfo {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw)?.todos)
      ? (asRecord(raw)?.todos as unknown[])
      : []
  const items: TodoSummaryItem[] = []
  for (const item of list) {
    const rec = asRecord(item)
    if (rec === undefined) continue
    const content = typeof rec.content === 'string' ? rec.content.trim() : ''
    if (content.length === 0) continue
    const status: TodoStatus =
      rec.status === 'completed' || rec.status === 'in_progress' ? rec.status : 'pending'
    items.push({ content, status })
  }
  const completed = items.filter((i) => i.status === 'completed').length
  const inProgress = items.filter((i) => i.status === 'in_progress').length
  const pending = items.length - completed - inProgress
  return {
    total: items.length,
    completed,
    inProgress,
    pending,
    percent: items.length > 0 ? Math.round((completed / items.length) * 100) : 0,
    items,
  }
}

/** 解析 `goal` 投影（值为 `{ goal: { objective, phase, ... }, roundsStarted } | null`）。 */
export function parseGoalSummary(raw: unknown): GoalSummaryInfo | null {
  const outer = asRecord(raw)
  const goal = asRecord(outer?.goal) ?? (outer !== undefined && typeof outer.objective === 'string' ? outer : undefined)
  if (goal === undefined) return null
  const objective = typeof goal.objective === 'string' ? goal.objective.trim() : ''
  if (objective.length === 0) return null
  return {
    objective,
    phase: typeof goal.phase === 'string' ? goal.phase : '',
    roundsStarted: typeof outer?.roundsStarted === 'number' ? outer.roundsStarted : 0,
  }
}

/** 大纲关键词过滤：支持普通子串与 `#N` 按提问序号（1 起）定位。 */
export function filterOutlineItems(items: readonly OutlineItem[], query: string): OutlineItem[] {
  const q = query.trim().toLowerCase()
  if (q.length === 0) return [...items]
  const hashMatch = /^#(\d+)$/.exec(q)
  if (hashMatch !== null) {
    const n = Number(hashMatch[1])
    return items[n - 1] !== undefined ? [items[n - 1]!] : []
  }
  return items.filter((item) => item.text.toLowerCase().includes(q))
}

function matchKey(text: string): string {
  return collapseWhitespace(text).slice(0, 30)
}

/**
 * 在官方消息流 DOM 的用户行文本里定位目标提问的下标。
 *
 * 为什么需要「第 k 个同前缀匹配」：用户常连发「继续」「好」，只按文本找会命中第一条；
 * 先数目标前面有几条相同前 30 字的提问，再在 DOM 里找第 k+1 个包含该前缀的行。
 *
 * 严格不做「盲序号兜底」：当更早分页尚未渲染进 DOM 时，目标全局序号 idx 往往远小于
 * 当前 DOM 行数（例如 idx=0 对当前第 30 条），按序号兜底会静默跳错气泡。返回 -1 交由
 * 调用方点「加载更早」分页拉取后重试，才是真正可靠的行为。
 */
export function pickDomIndexForItem(
  allItems: readonly OutlineItem[],
  targetSeq: number,
  domTexts: readonly string[],
): number {
  const idx = allItems.findIndex((item) => item.seq === targetSeq)
  if (idx < 0) return -1
  const domNorm = domTexts.map((t) => collapseWhitespace(t))
  const key = matchKey(allItems[idx]!.text)
  if (key.length === 0 || key.startsWith('[')) return -1
  let prior = 0
  for (let i = 0; i < idx; i += 1) {
    if (matchKey(allItems[i]!.text) === key) prior += 1
  }
  let seen = 0
  for (let i = 0; i < domNorm.length; i += 1) {
    if (domNorm[i]!.includes(key)) {
      if (seen === prior) return i
      seen += 1
    }
  }
  return -1
}

/** 大纲时间标签：今天显示 HH:mm，非今天带 MM-DD。 */
export function formatOutlineTime(time: number, now = Date.now()): string {
  if (!time) return ''
  const d = new Date(time)
  const n = new Date(now)
  const pad = (v: number): string => String(v).padStart(2, '0')
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return hm
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`
}
