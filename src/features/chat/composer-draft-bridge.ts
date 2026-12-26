/**
 * Composer 草稿桥纯注册表（与 React / 官方包类型解耦，便于 Vitest 单测）。
 *
 * 右栏 `BrowserTab` 不在 composer 插槽树里，拿不到 `inputActions`；挂载在
 * `conversation.input.right` 的桥宿主组件把自己的 `inputActions` 注册进来，
 * 其它面板（浏览器批注等）通过 `fillComposerDraft` 往当前输入框追加文字和图片。
 */
import { writeTextToClipboard } from '@/features/preview/table-tools'

export interface SessionDraftBridge {
  sessionId: string
  fillDraft: (
    text: string,
    imageDataUrls: readonly string[],
    mode: 'draft' | 'send',
  ) => Promise<{ ok: boolean; reason?: string }>
}

const bySession = new Map<string, SessionDraftBridge>()
let activeBridge: SessionDraftBridge | null = null

export function registerSessionDraftBridge(sessionId: string, bridge: SessionDraftBridge | null): void {
  if (bridge === null) {
    bySession.delete(sessionId)
    if (activeBridge?.sessionId === sessionId) {
      const rest = [...bySession.values()]
      activeBridge = rest.length > 0 ? rest[rest.length - 1]! : null
    }
    return
  }
  bySession.set(sessionId, bridge)
  activeBridge = bridge
}

export function hasDraftBridge(sessionId?: string): boolean {
  if (sessionId !== undefined && bySession.has(sessionId)) return true
  return activeBridge !== null
}

/** 把批注文字与截图填进当前会话输入框；若桥尚未就绪则把文字复制到剪贴板防丢失并返回原因。 */
export async function fillComposerDraft(
  sessionId: string | undefined,
  text: string,
  imageDataUrls: readonly string[],
  mode: 'draft' | 'send',
): Promise<{ ok: boolean; reason?: string; sessionId?: string }> {
  const bridge = (sessionId !== undefined ? bySession.get(sessionId) : undefined) ?? activeBridge
  if (bridge === null) {
    try {
      await writeTextToClipboard(text)
    } catch {
      /* 剪贴板不可用忽略 */
    }
    return { ok: false, reason: '输入框尚未就绪，已先把批注文字复制到剪贴板；请打开对话视图后粘贴并附截图。' }
  }
  try {
    const res = await bridge.fillDraft(text, imageDataUrls, mode)
    if (!res.ok) return { ok: false, reason: res.reason ?? '填入输入框失败' }
    return { ok: true, sessionId: bridge.sessionId }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
