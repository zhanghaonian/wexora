/**
 * Side Chat 消息折叠模型（A3）：把 `session.history` 事件流折叠成精简可渲染列表。
 *
 * 只取 `assistant/message`（按 step 落定的助手消息，避免与 `assistant/chunk` 重复计数），
 * 工具调用与结果按 `callId` 配对成一条可展开工具行。
 */

export interface SideEventLike {
  type: string
  seq: number
  data?: unknown
  surfaceOp?: string
}

export type SideChatItem =
  | { kind: 'user'; seq: number; text: string }
  | { kind: 'assistant'; seq: number; text: string }
  | { kind: 'tool'; seq: number; callId: string; name: string; summary: string; resultText: string; isError: boolean; done: boolean }
  | { kind: 'error'; seq: number; text: string }

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

export function textOfBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const obj = asObj(item)
    if (obj === undefined) continue
    if (typeof obj.text === 'string' && (obj.type === 'text' || obj.type === undefined)) parts.push(obj.text)
    else if (Array.isArray(obj.content)) parts.push(textOfBlocks(obj.content))
  }
  return parts.filter((p) => p.trim().length > 0).join('\n')
}

export function extractMessageText(data: unknown): string {
  const obj = asObj(data)
  if (obj === undefined) return ''
  const msg = asObj(obj.message)
  const fromMsg = msg !== undefined ? textOfBlocks(msg.content) : ''
  if (fromMsg.length > 0) return fromMsg
  return textOfBlocks(obj.content) || (typeof obj.text === 'string' ? obj.text : '')
}

export function toolArgsSummary(argsRaw: unknown): string {
  let args: Record<string, unknown> = {}
  if (typeof argsRaw === 'string') {
    try {
      const parsed = asObj(JSON.parse(argsRaw))
      if (parsed !== undefined) args = parsed
    } catch {
      const oneLine = argsRaw.replace(/\s+/g, ' ').trim()
      return oneLine.length > 90 ? `${oneLine.slice(0, 90)}…` : oneLine
    }
  } else if (asObj(argsRaw) !== undefined) {
    args = argsRaw as Record<string, unknown>
  }
  const firstString = ['path', 'file_path', 'command', 'pattern', 'query', 'prompt', 'url'].map((k) => args[k]).find((v) => typeof v === 'string')
  const text = typeof firstString === 'string' ? firstString : Object.keys(args).length === 0 ? '' : JSON.stringify(args)
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > 90 ? `${oneLine.slice(0, 90)}…` : oneLine
}

function outputText(data: Record<string, unknown>): string {
  const out = asObj(data.output)
  if (out !== undefined) {
    const stdout = typeof out.stdout === 'string' ? out.stdout : ''
    const stderr = typeof out.stderr === 'string' ? out.stderr : ''
    if (stdout || stderr) return [stdout, stderr].filter(Boolean).join('\n')
    if (typeof out.text === 'string') return out.text
  }
  return extractMessageText(data)
}

export function buildSideChatItems(events: readonly SideEventLike[]): SideChatItem[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq)
  const items: SideChatItem[] = []
  const toolIndexByCallId = new Map<string, number>()
  const seenAppendSeq = new Set<number>()

  for (const event of sorted) {
    const data = asObj(event.data) ?? {}
    if (event.type === 'user/message') {
      if (event.surfaceOp === 'replace') continue
      const text = extractMessageText(data)
      if (text.trim().length === 0) continue
      // 同一 seq 的重复 surface 事件去重。
      if (seenAppendSeq.has(event.seq)) continue
      seenAppendSeq.add(event.seq)
      items.push({ kind: 'user', seq: event.seq, text })
    } else if (event.type === 'assistant/message') {
      if (event.surfaceOp === 'replace') continue
      const text = extractMessageText(data)
      if (text.trim().length === 0) continue
      items.push({ kind: 'assistant', seq: event.seq, text })
    } else if (event.type === 'tool/call') {
      const callId = String(data.callId ?? data.id ?? `seq-${event.seq}`)
      const name = String(data.name ?? data.toolName ?? 'tool')
      const summary = toolArgsSummary(data.arguments ?? data.args)
      const item: SideChatItem = { kind: 'tool', seq: event.seq, callId, name, summary, resultText: '', isError: false, done: false }
      toolIndexByCallId.set(callId, items.length)
      items.push(item)
    } else if (event.type === 'tool/result') {
      const callId = String(data.callId ?? data.id ?? '')
      const idx = callId.length > 0 ? toolIndexByCallId.get(callId) : undefined
      const prev = idx !== undefined ? items[idx] : undefined
      const resultText = outputText(data)
      const isError = Boolean(data.error || data.isError === true)
      if (prev !== undefined && prev.kind === 'tool') {
        items[idx!] = { ...prev, resultText, isError: prev.isError || isError, done: true }
      }
    }
  }
  return items
}
