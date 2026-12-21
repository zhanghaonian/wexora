/**
 * 会话「产出文件」扫描（客户端侧）。
 *
 * 官方 `ui-deliverables` 依赖宿主在 Turn data 里发布 `deliverables`，
 * Wexora 自研后端没有这个字段，所以这里直接从 `session.history` 里扫
 * `write_file` / `edit_file` 的成功调用，按轮次汇总路径，供对话尾的
 * 产出文件行使用。产出文件点击后经 `openFile` → 预览器打开。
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
  data?: ToolCallEvent & ToolResultEvent
}

interface HistoryResponse {
  ok: boolean
  value?: { events?: Array<{ event?: SessionEventLike }> }
  error?: { message?: string }
}

const cache = new Map<string, Map<number, string[]>>()
const pending = new Map<string, Promise<void>>()

export function producedForTurn(sessionId: string, turn: number): string[] | null {
  return cache.get(sessionId)?.get(turn) ?? null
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
    const res = (await callPreviewRpc<HistoryResponse>('session.history', { sessionId }))
    if (res?.ok !== true) return
    const events = res.value?.events ?? []
    const calls = new Map<string, { turn: number; path: string }>()
    const okCallIds = new Set<string>()
    for (const entry of events) {
      const event = entry?.event
      if (event === undefined) continue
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
    const byTurn = new Map<number, string[]>()
    for (const [callId, { turn, path }] of calls.entries()) {
      if (!okCallIds.has(callId)) continue
      const list = byTurn.get(turn) ?? []
      if (!list.includes(path)) list.push(path)
      byTurn.set(turn, list)
    }
    cache.set(sessionId, byTurn)
  } catch {
    /* 历史拉取失败：本轮不显示产出行 */
  }
}

export function resetProduced(sessionId?: string): void {
  if (sessionId === undefined) cache.clear()
  else cache.delete(sessionId)
}
