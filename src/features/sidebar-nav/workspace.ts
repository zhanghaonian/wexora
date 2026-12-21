/**
 * 工作区管理的服务面。
 *
 * Wexora 的侧栏由 0.1.1 的 `ui-sidebar` / `ui-workspace` 渲染：树、分组、
 * 会话行与行内「重命名 / 删除」菜单都已具备，缺的是**标题行入口**——0.2.3
 * 的区头有「搜索 / 视图选项 / 添加工作区」，0.1.1 的组合因为没有目录流
 * （`directoryFlow`）占用方而不渲染「添加工作区」。
 *
 * 这里不重写工作区 UI，只把框架 runtime 的 `ctx.workspaces`（WorkspaceRuntime）
 * 与 `ctx.sessions` 暴露成一个全局只读门面，供 `workspace-header.ts` 注入的
 * 区头按钮与对话框调用。所有写操作都走 runtime 自己的方法，因此返回的快照会
 * 由 runtime 发布回 `useWorkspaces`，侧栏树自动刷新——直连 RPC 再刷新会漏掉
 * 运行时投影，所以刻意不这么做。
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'

/** 与框架 `WorkspaceView` 同形（这里只声明用到的字段）。 */
export interface WorkspaceView {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]
  createdAt?: string
  updatedAt?: string
}

/** 与框架 `WorkspaceListState` 同形的最小面。 */
export interface WorkspaceListState {
  items: readonly WorkspaceView[]
  /** runtime 派生的「最近活跃工作区」；没有当前会话时作为回退。 */
  recentWorkspaceId?: string
  baselinesReady?: boolean
}

/** 与宿主 `DirectoryListing` 同形（server 的 `host.listDirectory` 返回）。 */
export interface DirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

export interface DirectoryListing {
  path: string
  home: string
  crumbs: DirectoryEntry[]
  entries: DirectoryEntry[]
  truncated: boolean
}

/** `ctx.workspaces`（IWorkspaces）里本功能用到的方法。 */
interface WorkspaceRuntimeLike {
  list: {
    getSnapshot(): WorkspaceListState
    subscribe(listener: () => void): () => void
  }
  create(input: { path: string }): Promise<WorkspaceView>
  rename(workspaceId: string, title: string): Promise<WorkspaceView>
  delete(workspaceId: string): Promise<void>
  listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing>
  createDirectory(path: string, name: string): Promise<string>
  startSession(workspaceId?: string): void
  refresh(): Promise<void>
}

/** `ctx.sessions` 里只取当前选择，用来定位「当前工作区」。 */
interface SessionsRuntimeLike {
  list: { getSnapshot(): { current?: string } }
}

/**
 * 暴露给注入 DOM 的工作区门面。全部方法都来自框架 runtime，调用即生效。
 */
export interface WorkspaceHost {
  getList(): WorkspaceListState
  subscribe(listener: () => void): () => void
  create(path: string): Promise<WorkspaceView>
  rename(workspaceId: string, title: string): Promise<WorkspaceView>
  remove(workspaceId: string): Promise<void>
  listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing>
  createDirectory(path: string, name: string): Promise<string>
  startSession(workspaceId?: string): void
  refresh(): Promise<void>
  currentSessionId(): string | undefined
}

declare global {
  interface Window {
    __wexoraWorkspaces?: WorkspaceHost
  }
}

/**
 * 把 `ctx.workspaces` / `ctx.sessions` 包成全局门面。
 *
 * 由页面插件（`@/features/pages/plugin`，已 inject `workspaces` / `sessions`）
 * 在 apply 时调用一次；拆包后注入脚本与本模块可能是两个实例，所以状态挂在
 * `window` 上而不是模块级。
 */
export function installWorkspaceHost(ctx: ClientContext): void {
  const runtime = ctx.get('workspaces') as unknown as WorkspaceRuntimeLike | undefined
  const sessions = ctx.get('sessions') as unknown as SessionsRuntimeLike | undefined
  if (runtime === undefined || sessions === undefined) return
  const host: WorkspaceHost = {
    getList: () => runtime.list.getSnapshot(),
    subscribe: (listener) => runtime.list.subscribe(listener),
    create: (path) => runtime.create({ path }),
    rename: (workspaceId, title) => runtime.rename(workspaceId, title),
    remove: (workspaceId) => runtime.delete(workspaceId),
    listDirectory: (path, signal) => runtime.listDirectory(path, signal),
    createDirectory: (path, name) => runtime.createDirectory(path, name),
    startSession: (workspaceId) => runtime.startSession(workspaceId),
    refresh: () => runtime.refresh(),
    currentSessionId: () => sessions.list.getSnapshot().current,
  }
  window.__wexoraWorkspaces = host
}

export function getWorkspaceHost(): WorkspaceHost | null {
  return window.__wexoraWorkspaces ?? null
}

/**
 * 「当前工作区」= 当前会话所属的工作区，否则最近活跃工作区，再否则列表首项。
 *
 * 与 0.2.3 的 `recentWorkspaceId` 语义一致；优先按会话归属更准确
 * （最近活跃可能把空白新会话的目标也算进去）。
 */
export function getCurrentWorkspace(host: WorkspaceHost): WorkspaceView | undefined {
  const state = host.getList()
  const current = host.currentSessionId()
  if (current !== undefined) {
    const owned = state.items.find((item) => item.sessionIds.includes(current))
    if (owned !== undefined) return owned
  }
  if (state.recentWorkspaceId !== undefined) {
    const recent = state.items.find((item) => item.workspaceId === state.recentWorkspaceId)
    if (recent !== undefined) return recent
  }
  return state.items[0]
}

/** 默认工作区不可删除（与 server `workspace.delete` 的约束一致）。 */
export function canDeleteWorkspace(workspace: WorkspaceView | undefined): boolean {
  return workspace !== undefined && workspace.workspaceId !== 'default'
}
