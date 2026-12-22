/**
 * 会话「产出文件」扫描（客户端侧）。
 *
 * 官方 `ui-deliverables` 依赖宿主在 Turn data 里发布 `deliverables`，
 * Wexora 自研后端没有这个字段，所以这里直接从 `session.history` 里扫
 * `write_file` / `edit_file` 的成功调用，按轮次汇总路径，供对话尾的
 * 产出文件行使用。产出文件点击后经 `openFile` → 预览器打开。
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

function pathOf(args: unknown): string | undefined {
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args) as { path?: unknown }
      return typeof parsed?.path === 'string' ? parsed.path : undefined
    } catch {
      return undefined
    }
  }
  if (typeof args === 'object' && args !== null) {
    const path = (args as { path?: unknown }).path
    return typeof path === 'string' ? path : undefined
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

/** 从工具结果文本里取「已写入 <path>」的绝对路径（服务端会回显解析后的路径）。 */
function pathFromResultText(text: string): string | undefined {
  const match = /(?:已写入|于)\s+([^\s（(]+)/.exec(text)
  return match?.[1]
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
    const calls = new Map<string, { turn: number; path: string }>()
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
        if (data?.name !== 'write_file' && data?.name !== 'edit_file') continue
        const turn = typeof data.turn === 'number' ? data.turn : 0
        const path = pathOf(data.arguments)
        if (typeof data.callId === 'string' && path !== undefined && path.length > 0) {
          calls.set(data.callId, { turn, path })
        }
      }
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
      // 工具结果里回显的是解析后的绝对路径，优先用它（参数里的相对路径
      // 在换会话 / 换工作区后可能解析不到）。
      const resultPath = pathFromResultText(resultTextOf(message))
      if (resultPath !== undefined) {
        const record = calls.get(callId)
        if (record !== undefined) calls.set(callId, { ...record, path: resultPath })
      }
    }
    for (const [callId, { turn, path }] of calls.entries()) {
      if (!okCallIds.has(callId)) continue
      const list = bySession.get(turn) ?? []
      if (!list.includes(path)) list.push(path)
      bySession.set(turn, list)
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
