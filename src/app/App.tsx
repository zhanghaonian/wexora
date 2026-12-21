import React from 'react'
import { ChatDomain } from '@/features/chat'

/**
 * Wexora 应用根。
 *
 * 界面直接用客户端的对话域实现（`dsh-client-ui-conversation` 等 27 个客户端插件，
 * 由 `@/features/chat` 装配进 cordis 客户端运行时，渲染交给框架的 uiRenderer）。
 * 这里只做挂载，不重写 UI。
 */
export function App(): React.JSX.Element {
  return <ChatDomain />
}
