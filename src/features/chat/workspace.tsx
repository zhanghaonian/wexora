/**
 * Wexora 工作区选择器的 cordis 客户端插件。
 *
 * 补 0.1.1-rc.2 相对 0.2.3 缺的一块：`directoryFlow` 的**占用者**。
 * ui-workspace 的 `WorkspaceBrowser`（侧栏「工作区」区头）与 `WorkspacePicker`
 * （hero 空态）都只在 directoryFlow 被占用时才渲染「添加工作区…」入口
 * （见 ui-workspace README）。这里占用两个 slot，把 picker 的
 * `open / onPicked / onCancel / onError` 契约接到 sidebar-nav 已有的
 * 应用内目录浏览对话框（`workspace-header.ts`），不重写菜单与浏览器。
 *
 * 于是侧栏区头的「添加工作区」按钮由框架自己渲染（形态与框架一致），
 * 工作区行的重命名 / 删除也由框架的行内悬停菜单负责，Wexora 不再自绘
 * 区头按钮。
 *
 * 名册顺序：必须排在 `@deepseek-ai/dsh-client-ui-workspace` 之后（它声明了
 * 本插件占用的 directoryFlow 子 slot）。`slots.inject()` 本身会等声明就绪，
 * 顺序只影响诊断，但保持拓扑顺序便于阅读。
 */

import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import {
  closeDirectoryFlowDialog,
  openDirectoryFlowDialog,
  type DirectoryFlowHandlers,
} from '@/features/sidebar-nav/workspace-header'

/** cordis 服务依赖（服务名，不是包名）。 */
export const inject = ['slots'] as const

/** directoryFlow 子 slot 的 owner 契约（ui-workspace 定义）。 */
interface DirectoryFlowOwner {
  open: boolean
  busy: boolean
  onPicked: (path: string) => void
  onCancel: () => void
  onError: (message: string) => void
}

/**
 * 目录流占用者：不在 React 树里绘制，而是在 `open` 翻真时打开 sidebar-nav 的
 * 应用内目录浏览对话框（portal 到 body）。所有者翻 `open=false` 时由 effect
 * 清理关闭；用户取消 / 出错经回调上抛给所有者（WorkspacePickFlow 的错误面）。
 */
function DirectoryFlow(owner: DirectoryFlowOwner): null {
  const ownerRef = React.useRef(owner)
  ownerRef.current = owner

  React.useEffect(() => {
    if (!owner.open) return
    const handlers: DirectoryFlowHandlers = {
      onPicked: (path) => ownerRef.current.onPicked(path),
      onCancel: () => ownerRef.current.onCancel(),
      onError: (message) => ownerRef.current.onError(message),
    }
    openDirectoryFlowDialog(handlers)
    return () => closeDirectoryFlowDialog()
  }, [owner.open])

  return null
}

export function apply(ctx: Context): void {
  // 1) hero 空态的工作区选择器（ui-workspace 的 WorkspacePicker）。
  ctx.slots.inject('conversation.hero.workspace.directoryFlow', () =>
    ctx.slots.register(
      { name: 'conversation.hero.workspace.directoryFlow' },
      DirectoryFlow as never,
    ),
  )

  // 2) 侧栏「工作区」区头的「添加工作区」按钮（ui-workspace 的 WorkspaceBrowser）。
  //    占用后框架自己渲染该按钮，区头形态与框架一致（搜索 / 视图选项 / 添加）。
  ctx.slots.inject('sidebar.workspaces.directoryFlow', () =>
    ctx.slots.register(
      { name: 'sidebar.workspaces.directoryFlow' },
      DirectoryFlow as never,
    ),
  )
}