/**
 * 右栏终端「预填命令待确认」桥（P2-2）。
 *
 * 只把命令字符串写进 pty stdin（不带换行 `\n`），shell 显示在提示符后，
 * 由用户检查后自己按回车执行——绝不裸执行命令。
 */
import { openTerminalTab } from './right-panel-store'

type PrefillHandler = (text: string) => boolean

interface PrefillBridge {
  handlers: Set<PrefillHandler>
  pending: string[]
}

const key = '__wexoraTerminalPrefillBridge'

function bridge(): PrefillBridge {
  const ref = window as unknown as Record<string, PrefillBridge | undefined>
  if (ref[key] === undefined) ref[key] = { handlers: new Set(), pending: [] }
  return ref[key]!
}

function flush(bridgeObj: PrefillBridge): void {
  if (bridgeObj.pending.length === 0 || bridgeObj.handlers.size === 0) return
  const remaining: string[] = []
  for (const text of bridgeObj.pending) {
    let delivered = false
    for (const handler of bridgeObj.handlers) {
      try {
        if (handler(text)) {
          delivered = true
          break
        }
      } catch {
        /* 终端尚未就绪，保留待重试 */
      }
    }
    if (!delivered) remaining.push(text)
  }
  bridgeObj.pending = remaining
}

export function prefillTerminal(command: string, sessionId?: string): void {
  const text = command.trim()
  if (text.length === 0) return
  openTerminalTab(sessionId)
  const b = bridge()
  b.pending.push(text)
  if (b.pending.length > 20) b.pending.splice(0, b.pending.length - 20)
  flush(b)
  // 终端标签首次挂载与 WS 建连需要一点时间，分几次重试把待确认命令送到输入行。
  for (const delay of [400, 1200, 2500]) {
    window.setTimeout(() => flush(bridge()), delay)
  }
}

export function registerTerminalPrefillHandler(handler: PrefillHandler): () => void {
  const b = bridge()
  b.handlers.add(handler)
  flush(b)
  return () => {
    b.handlers.delete(handler)
  }
}
