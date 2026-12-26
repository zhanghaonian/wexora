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

import type { SlotComponent } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { RightPanel } from './RightPanel'
import { openPreview, setExternalOpener } from './store'
import { setCurrentSession } from './right-panel-store'

export const inject = ['slots', 'connection', 'workspaces', 'sessions', 'layout'] as const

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

  // P1-5 / P1-3：
  // - 删掉 conversationEvents fold `update` 里的全局 `invalidateProduced()` 副作用；
  //   改为 `DeliverableCard` 订阅会话 running 下降沿按会话精准失效（带版本订阅通知）。
  // - 不再在 `tool.call.toolview` 抢占 write_file / edit_file / write / edit：
  //   源码文件渲染红绿 DiffBlock（由后端 view 驱动），办公/打包交付物统一在对话尾
  //   `DeliverableCard` 与右侧「交付物」页展示，不再把源码一律叫「交付物」。

  ctx.slots.register(
    {
      name: 'shell.overlay',
      // `scope` 不是 register 选项：它由 SlotMap 条目声明（ui-layout 把
      // `shell.overlay` 声明成 kind:'list' / scope:'root'），运行时读 spec.scope。
      id: 'wexora-preview',
      order: 10,
      label: '预览器',
    },
    RightPanel satisfies SlotComponent<Record<string, never>>,
  )
}
