/**
 * Wexora 工作区选择器的 cordis 客户端插件。
 *
 * 补 0.1.1-rc.2 相对 0.2.3 缺的一块：`directoryFlow` 的**占用者**。
 * ui-workspace 的 `WorkspaceBrowser`（侧栏「工作区」区头）与 `WorkspacePicker`
 * （hero 空态）都只在 directoryFlow 被占用时才渲染「添加工作区…」入口
 * （见 ui-workspace README）。这里占用两个 slot，把 picker 的
 * `open / onPicked / onCancel / onError` 契约接到**系统原生文件夹选择框**
 * （壳的 `wexora:pick-directory`，对齐 dsh 0.2.3 的 directory-picker-native）：
 * 点「添加工作区」直接弹出操作系统选择框，选中即创建，不再走应用内目录树。
 *
 * 浏览器 dev 模式没有壳桥（`window.wexora` 不存在），此时回退到应用内目录
 * 浏览对话框（`workspace-header.ts`），保证 web 构建仍可添加工作区。
 *
 * 名册顺序：必须排在 `@deepseek-ai/dsh-client-ui-workspace` 之后（它声明了
 * 本插件占用的 directoryFlow 子 slot）。`slots.inject()` 本身会等声明就绪，
 * 顺序只影响诊断，但保持拓扑顺序便于阅读。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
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
 * 目录流占用者：不在 React 树里绘制。`open` 上升沿只武装一次，调起系统原生
 * 文件夹选择框；重渲染（包括采纳期间 `busy` 而 `open` 仍为真）不会开第二个
 * 选择框。owner 撤回 `open` 会重新武装。结果经 ref 回报，落到 owner 最新的
 * 处理器上。浏览器 dev 模式无壳桥时回退到应用内目录浏览。
 */
function DirectoryFlow(owner: DirectoryFlowOwner): null {
  const tUi = useT(WEXORA_CHAT_NS);
  const ownerRef = React.useRef(owner)
  ownerRef.current = owner
  /** 每个 `open` 上升沿只武装一次；`open` 落回 false 才重新武装。 */
  const armedRef = React.useRef(false)
  /** `open` 落回 false 时递增，丢弃已经打开的选择框的迟到结果。 */
  const generationRef = React.useRef(0)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  React.useEffect(() => {
    if (!owner.open) {
      armedRef.current = false
      generationRef.current += 1
      return
    }
    if (armedRef.current) return
    armedRef.current = true
    const generation = generationRef.current

    const bridge = typeof window === 'undefined' ? undefined : window.wexora
    if (bridge?.pickDirectory === undefined) {
      // 无壳桥（web / 浏览器 dev）：回退到应用内目录浏览对话框。
      const handlers: DirectoryFlowHandlers = {
        onPicked: (path) => ownerRef.current.onPicked(path),
        onCancel: () => ownerRef.current.onCancel(),
        onError: (message) => ownerRef.current.onError(message),
      }
      openDirectoryFlowDialog(handlers)
      return () => closeDirectoryFlowDialog()
    }

    bridge.pickDirectory({ title: tUi('addWorkspace') }).then(
      (result) => {
        if (!mountedRef.current || generation !== generationRef.current) return
        if (result.canceled || result.paths.length === 0) ownerRef.current.onCancel()
        else ownerRef.current.onPicked(result.paths[0])
      },
      (cause: unknown) => {
        if (!mountedRef.current || generation !== generationRef.current) return
        ownerRef.current.onError(cause instanceof Error ? cause.message : String(cause))
      },
    )
  }, [owner.open, tUi])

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