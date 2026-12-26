/**
 * 从任意会话分叉到右栏 Side Chat 的动作桥（A3）。
 */
import { callRpc } from '@/features/chat/rpc-bridge'
import { openSideChatTab } from './right-panel-store'

export async function forkIntoSideChat(sourceSessionId: string, atSeq?: number, titleHint?: string): Promise<string> {
  const cleanHint = typeof titleHint === 'string' ? titleHint.replace(/\s+/g, ' ').trim().slice(0, 18) : ''
  const res = (await callRpc('session.forkForSideChat', {
    sessionId: sourceSessionId,
    ...(atSeq !== undefined ? { atSeq } : {}),
    ...(cleanHint.length > 0 ? { title: cleanHint } : {}),
  })) as { sessionId: string }
  openSideChatTab(res.sessionId, cleanHint.length > 0 ? `支线 · ${cleanHint.slice(0, 10)}` : '支线聊天')
  return res.sessionId
}
