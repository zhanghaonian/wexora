/**
 * 预览器插件：把「打开文件」从系统默认应用改成对话区右侧的预览器。
 *
 * - 注册 `shell.overlay` 的 `PreviewHost`（右钉面板）；
 * - 补丁 `ctx.workspaces.openPath`：会话内文件链接 / 产出文件 / 行内代码引用
 *   点击后不再交给系统应用，而是打开预览器（0.2.3 的默认行为）；
 * - 注册 `tool.call.toolview` 的交付物卡片：变更类工具（write_file / edit_file）
 *   写出的文件在模型输出流里显示为卡片（生成中占位、完成后可打开）；
 * - 注册 `conversation.chat.turnTail` 的产出文件行；
 * - 保留系统打开器，供面板的「在应用中打开」使用。
 */

import type { ComponentType } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { RightPanel } from './RightPanel'
import { ProducedFilesRow } from './ProducedFilesRow'
import { DeliverableToolView } from './DeliverableToolView'
import { openPreview, setExternalOpener } from './store'
import { invalidateProduced } from './produced'
import { setCurrentSession } from './right-panel-store'

export const inject = ['slots', 'connection', 'workspaces', 'sessions', 'layout', 'conversationEvents'] as const

interface WorkspaceRuntimeLike {
  openPath?: (path: string) => Promise<unknown>
}

interface SessionsRuntimeLike {
  list: { getSnapshot(): { current?: string }; subscribe?(listener: () => void): () => void }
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

  // 面板的「开始」指南 / 交付物页按当前会话取数：会话切换时同步给面板。
  const syncSession = (): void => {
    setCurrentSession(sessions?.list.getSnapshot().current)
  }
  syncSession()
  ctx.effect(() => sessions?.list.subscribe?.(syncSession) ?? (() => undefined), 'wexora-preview: session sync')

  // 回合结束 → 作废产出缓存：交付物页 / 回合尾产出行下次读取会重新增量扫描。
  ctx.effect(
    () =>
      ctx.conversationEvents?.register({
        kind: 'wexora-produced-invalidate',
        match: (event) => (event.type === 'turn/end' ? { id: String(event.data.turn), role: 'update' } : null),
        start: () => ({}),
        update: () => {
          invalidateProduced()
          return {}
        },
      }) ?? (() => undefined),
    'wexora-preview: produced invalidate',
  )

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

  // 交付物工具卡片：内联在模型输出流里，生成中显示占位、完成后可打开。
  // 变更类工具（write_file / edit_file，框架别名 write / edit）写出的文件
  // 就是交付物；注册到 tool.call.toolview 的 keyed 座位，运行中与已结束都渲染。
  ctx.slots.inject('tool.call.toolview', () => {
    const dispose: Array<() => void> = []
    for (const key of ['write_file', 'edit_file', 'write', 'edit']) {
      dispose.push(
        ctx.slots.register(
          { name: 'tool.call.toolview', key },
          DeliverableToolView as unknown as ComponentType,
        ),
      )
    }
    return () => {
      for (const fn of dispose) fn()
    }
  })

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
