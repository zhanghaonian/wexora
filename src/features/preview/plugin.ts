/**
 * 预览器插件：把「打开文件」从系统默认应用改成对话区右侧的预览器。
 *
 * - 注册 `shell.overlay` 的 `PreviewHost`（右钉面板）；
 * - 补丁 `ctx.workspaces.openPath`：会话内文件链接 / 产出文件 / 行内代码引用
 *   点击后不再交给系统应用，而是打开预览器（0.2.3 的默认行为）；
 * - 保留系统打开器，供面板的「在应用中打开」使用。
 */

import type { ComponentType } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { RightPanel } from './RightPanel'
import { ProducedFilesRow } from './ProducedFilesRow'
import { openPreview, setExternalOpener } from './store'

export const inject = ['slots', 'connection', 'workspaces', 'sessions', 'layout'] as const

interface WorkspaceRuntimeLike {
  openPath?: (path: string) => Promise<unknown>
}

interface SessionsRuntimeLike {
  list: { getSnapshot(): { current?: string } }
}

export function apply(ctx: ClientContext): void {
  const sessions = ctx.get('sessions') as SessionsRuntimeLike | undefined
  const workspaces = ctx.get('workspaces') as WorkspaceRuntimeLike | undefined
  if (workspaces !== undefined && typeof workspaces.openPath === 'function') {
    const original = workspaces.openPath.bind(workspaces)
    setExternalOpener((path: string) => original(path))
    workspaces.openPath = async (path: string): Promise<unknown> => {
      const sessionId = sessions?.list.getSnapshot().current
      openPreview({ kind: 'file', path, sessionId })
      return {}
    }
  }

  // 对话尾的产出文件行（点击 → 预览器）。
  ctx.slots.inject('conversation.chat.turnTail', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.turnTail',
        select: () => ({}),
        inject: (sessionId: string) => ({ sessionId }),
      },
      ProducedFilesRow as unknown as ComponentType,
    ),
  )

  ctx.slots.register(
    {
      name: 'shell.overlay',
      id: 'wexora-preview',
      scope: 'root',
      order: 10,
      label: '预览器',
    },
    RightPanel as unknown as ComponentType,
  )
}
