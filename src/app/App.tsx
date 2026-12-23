import React from 'react'
import { ChatDomain } from '@/features/chat'
import { useLayoutShortcuts } from '@/features/chat/chrome-components'

/**
 * Wexora 应用根。
 *
 * 界面直接用客户端的对话域实现（`dsh-client-ui-conversation` 等 27 个客户端插件，
 * 由 `@/features/chat` 装配进 cordis 客户端运行时，渲染交给框架的 uiRenderer）。
 * 这里只做挂载，不重写 UI。
 *
 * 全局快捷键挂在这里而不是会话头的 `HeaderUtilities`：后者只在**有会话**时渲染，
 * 空白态下 `Ctrl+T` / `Ctrl+\`` 就失效了。
 */
export function App(): React.JSX.Element {
  useLayoutShortcuts()
  return <ChatDomain />
}
