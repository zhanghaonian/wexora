/**
 * 会话「产出文件」扫描（客户端侧）。
 *
 * 官方 `ui-deliverables` 依赖宿主在 Turn data 里发布 `deliverables`，
 * Wexora 自研后端没有这个字段，所以这里直接从 `session.history` 里扫
 * 成功的写文件类工具调用，按轮次汇总路径，供对话尾的交付物卡片 /
 * 右侧「交付物」页使用。产出文件点击后经 `openFile` → 预览器打开。
 *
 * 为什么不再从结论正文里正则抠路径：结论经常提到「之前工作区里那份
 * xxx.pptx 跟本次无关，我没有动它」，按正文抠会把没生成的文件也算成
 * 交付物，和工具实际写出的文件对不上。这里以工具结果为准。
 *
 * 覆盖的写文件工具：write_file / edit_file（含框架别名 write / edit）、
 * office_write（docx/xlsx/pptx/csv）、chart / svg / image、calendar / mail、
 * browser_screenshot；notebook_exec / run_command 的结果里若出现
 * 「已生成 / 已写入 / 已保存」标记，也按结果文本里的绝对路径收集。
 *
 * 增量：每个会话记住已扫到的最远 seq，再次扫描只拉 `sinceSeq` 之后的事件
 * （后端 `session.history` 支持），避免长会话每次全量重扫。
 */

import { callPreviewRpc } from './rpc'

interface ToolCallEvent {
  turn?: number
  callId?: string
  name?: string
  /** 工具参数：wire 上是 JSON 字符串，也可能是已解析对象。 */
  arguments?: unknown
}

/** 明确会写文件的工具（按工具名收集参数里的 path）。 */
const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write',
  'edit',
  'office_write',
  'chart',
  'calendar',
  'mail',
  'svg',
  'image',
  'browser_screenshot',
])

/** 结果文本里出现这些标记时，说明工具确实落盘了文件。 */
const GENERATED_MARKER_RE = /(?:已生成|已写入|已保存|已导出|已创建|已输出|saved(?:\s+to)?|saved:)/i

const FILE_EXTENSIONS =
  'pptx|ppt|docx|doc|xlsx|xls|csv|tsv|pdf|png|jpe?g|gif|webp|bmp|svg|ico|avif|md|markdown|mdx|txt|json|ya?ml|toml|xml|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|hpp|cs|php|sql|sh|bat|ps1|ics|eml|zip|rar|7z|tar|gz|mp3|mp4|wav|webm|mov|avi|mkv|m4a|ogg|flac'

/** 结果文本里的 Windows 绝对路径（遇到空白 / 中英文标点就停）。 */
const ABS_PATH_RE = new RegExp(
  `[A-Za-z]:[\\\\/][^\\s"'<>|（）()【】，。；:]+?\\.(?:${FILE_EXTENSIONS})`,
  'gi',
)

function parseArgs(args: unknown): Record<string, unknown> | undefined {
  if (typeof args === 'string') {
    if (args.trim().length === 0) return undefined
    try {
      const parsed = JSON.parse(args) as unknown
      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  return typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : undefined
}

/** 工具参数里的输出路径（不同工具字段名不完全一致）。 */
function pathOf(args: unknown): string | undefined {
  const parsed = parseArgs(args)
  if (parsed === undefined) return undefined
  for (const key of ['path', 'file', 'output', 'target', 'save_path', 'savePath', 'filename']) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

interface ToolResultEvent {
  message?: {
    source?: { callId?: string }
    content?: Array<{
      toolCallId?: string
      isError?: boolean
      content?: Array<{ type?: string; text?: string }>
    }>
  }
  error?: unknown
}

interface SessionEventLike {
  type?: string
  seq?: number
  data?: ToolCallEvent & ToolResultEvent
}

interface HistoryResponse {
  events?: Array<{ event?: SessionEventLike }>
  hasMore?: boolean
}

/** 每个会话的按轮次产出文件。 */
const cache = new Map<string, Map<number, string[]>>()
/** 每个会话已扫到的最远 seq（增量拉取的游标）。 */
const cursor = new Map<string, number>()
/** 进行中的扫描（并发调用共用同一次拉取）。 */
const pending = new Map<string, Promise<void>>()

export function producedForTurn(sessionId: string, turn: number): string[] | null {
  return cache.get(sessionId)?.get(turn) ?? null
}

/** 本会话所有有产出的轮次（升序），供交付物页汇总。 */
export function producedTurns(sessionId: string): Array<{ turn: number; paths: string[] }> {
  const bySession = cache.get(sessionId)
  if (bySession === undefined) return []
  return [...bySession.entries()]
    .filter(([, paths]) => paths.length > 0)
    .sort((a, b) => a[0] - b[0])
    .map(([turn, paths]) => ({ turn, paths: [...paths] }))
}

/** 从工具结果文本里取所有绝对路径（服务端回显的解析后路径）。 */
function pathsFromResultText(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(ABS_PATH_RE)) {
    const value = match[0]
    if (value.length === 0 || seen.has(value)) continue
    seen.add(value)
    found.push(value)
  }
  return found
}

/**
 * 去掉「相对路径 + 同一文件的绝对路径」重复。
 *
 * 工具参数里常是相对路径（`智能体汇报.pptx`），结果文本里回显的是绝对路径
 * （`C:\...\workspace\智能体汇报.pptx`）。两者是同一个文件，只留绝对路径。
 */
function dedupePaths(paths: string[]): string[] {
  const absolute = paths.filter((path) => /^[A-Za-z]:[\\/]/u.test(path))
  const relative = paths.filter((path) => !/^[A-Za-z]:[\\/]/u.test(path))
  return [...absolute, ...relative.filter((path) => !absolute.some((item) => item.endsWith(path)))]
}

/** 取 tool/result 的正文文本（wire 形状：message.content[0].content[0].text）。 */
function resultTextOf(message: ToolResultEvent['message']): string {
  const parts = message?.content ?? []
  const first = parts[0]
  if (first === undefined) return ''
  const nested = first.content ?? []
  return nested.map((item) => (typeof item.text === 'string' ? item.text : '')).join('')
}

/** 拉取会话历史并汇总每轮产出文件（幂等；并发调用共用同一次拉取）。 */
export async function ensureProduced(sessionId: string): Promise<void> {
  const existing = pending.get(sessionId)
  if (existing !== undefined) return existing
  const task = scanProduced(sessionId).finally(() => {
    pending.delete(sessionId)
  })
  pending.set(sessionId, task)
  return task
}

async function scanProduced(sessionId: string): Promise<void> {
  try {
    const since = cursor.get(sessionId)
    const res = await callPreviewRpc<HistoryResponse>('session.history', {
      sessionId,
      ...(since === undefined ? {} : { sinceSeq: since }),
    })
    const events = res?.events ?? []
    if (events.length === 0) return

    const bySession = cache.get(sessionId) ?? new Map<number, string[]>()
    /** callId → { turn, name, argPath } */
    const calls = new Map<string, { turn: number; name: string; argPath?: string }>()
    const okCallIds = new Set<string>()
    // 游标只推进到已结束的回合：运行中的回合可能还没发 tool/result，提前推进
    // 会把它漏掉（下次增量扫描不会再拉这段）。
    let maxSeq = since ?? 0
    let endedSeq = since ?? 0

    for (const entry of events) {
      const event = entry?.event
      if (event === undefined) continue
      if (typeof event.seq === 'number' && event.seq > maxSeq) maxSeq = event.seq
      if (event.type === 'turn/end' && typeof event.seq === 'number' && event.seq > endedSeq) {
        endedSeq = event.seq
      }
      if (event.type === 'tool/call') {
        const data = event.data as ToolCallEvent
        const name = typeof data?.name === 'string' ? data.name : ''
        if (typeof data?.callId !== 'string') continue
        const turn = typeof data.turn === 'number' ? data.turn : 0
        const argPath = pathOf(data.arguments)
        calls.set(data.callId, { turn, name, ...(argPath === undefined ? {} : { argPath }) })
      }
    }

    const addPath = (turn: number, path: string): void => {
      const trimmed = path.trim()
      if (trimmed.length === 0) return
      const list = bySession.get(turn) ?? []
      if (!list.includes(trimmed)) list.push(trimmed)
      bySession.set(turn, list)
    }

    for (const entry of events) {
      const event = entry?.event
      if (event?.type !== 'tool/result') continue
      const data = event.data as ToolResultEvent
      const message = data?.message
      const callId = message?.source?.callId ?? message?.content?.[0]?.toolCallId
      if (typeof callId !== 'string') continue
      const failed = data?.error !== undefined || message?.content?.[0]?.isError === true
      if (failed) continue
      okCallIds.add(callId)
      const call = calls.get(callId)
      if (call === undefined) continue
      const text = resultTextOf(message)
      const writeLike = WRITE_TOOLS.has(call.name)
      const generated = GENERATED_MARKER_RE.test(text)
      // 明确写文件的工具：参数里的 path + 结果里回显的绝对路径都要。
      // 其他工具（notebook_exec / run_command）：只有结果文本带「已生成」
      // 之类标记时才收，避免把 read_file / list_dir 的路径误算成产出。
      if (writeLike) {
        if (call.argPath !== undefined) addPath(call.turn, call.argPath)
        for (const path of pathsFromResultText(text)) addPath(call.turn, path)
      } else if (generated) {
        for (const path of pathsFromResultText(text)) addPath(call.turn, path)
      }
    }

    // 只保留成功调用对应的产出（失败的工具结果已经跳过，这里再兜底一次）。
    for (const [callId, call] of calls.entries()) {
      if (!okCallIds.has(callId)) continue
      if (call.argPath !== undefined && WRITE_TOOLS.has(call.name)) addPath(call.turn, call.argPath)
    }

    // 相对路径与同一文件的绝对路径去重。
    for (const [turn, paths] of bySession.entries()) {
      bySession.set(turn, dedupePaths(paths))
    }

    cache.set(sessionId, bySession)
    // 只把游标推进到已结束回合的末尾；运行中的回合下次会重新拉。
    cursor.set(sessionId, endedSeq > (since ?? 0) ? endedSeq : maxSeq)
  } catch {
    /* 历史拉取失败：本轮不显示产出行 */
  }
}

/** 作废某会话的产出缓存（新回合完成后调用，下次读取会重新增量扫描）。 */
export function invalidateProduced(sessionId?: string): void {
  if (sessionId === undefined) {
    cache.clear()
    cursor.clear()
  } else {
    cache.delete(sessionId)
    cursor.delete(sessionId)
  }
}

export function resetProduced(sessionId?: string): void {
  invalidateProduced(sessionId)
}