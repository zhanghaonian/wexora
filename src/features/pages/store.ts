/**
 * 「页面」状态：侧栏的「智能体 / 机器人 / MCP 与技能」入口打开的是整片页面，
 * 不是设置弹框。
 *
 * 页面本身由 `shell.overlay` 插槽承载（框架布局自带的全局覆盖层），
 * 这里只存「当前是哪一页」，并暴露给侧栏入口与顶部菜单用。
 *
 * 状态挂在 window 上、全局唯一：本模块会被动态 import 的页面插件与静态引用的
 * 侧栏入口同时引用，拆包后可能是两个模块实例，各自持状态会导致「设了页面却不显示」。
 */

export type PageId = 'agent' | 'mcp-skills' | 'bots'

/** 页面对应的框架设置分区 id（`settings.section` 的注册 id）。 */
export const PAGE_SECTION: Record<PageId, string> = {
  agent: 'wexora-agent',
  'mcp-skills': 'wexora-mcp-skills',
  bots: 'wexora-bots',
}

export const PAGE_TITLE: Record<PageId, string> = {
  agent: '智能体',
  'mcp-skills': 'MCP 与技能',
  bots: '机器人',
}

type Listener = () => void

export interface PageTabRequest {
  tab: string
  seq: number
}

interface PageState {
  current: PageId | null
  tabRequest?: PageTabRequest
  listeners: Set<Listener>
}

const globalRef = window as unknown as { __wexoraPageState?: PageState }

function ensureState(): PageState {
  if (globalRef.__wexoraPageState === undefined) {
    globalRef.__wexoraPageState = { current: null, listeners: new Set<Listener>() }
  }
  return globalRef.__wexoraPageState
}

export function getPageTabRequest(): PageTabRequest | undefined {
  return ensureState().tabRequest
}

export function getPage(): PageId | null {
  return ensureState().current
}

export function subscribePage(listener: Listener): () => void {
  const state = ensureState()
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

export function openPage(id: PageId, options?: { tab?: string }): void {
  const state = ensureState()
  if (state.current === id && options?.tab === undefined) return
  state.current = id
  if (options?.tab !== undefined) {
    const seq = (state.tabRequest?.seq ?? 0) + 1
    state.tabRequest = { tab: options.tab, seq }
  } else {
    state.tabRequest = undefined
  }
  for (const listener of [...state.listeners]) listener()
}

export function closePage(): void {
  const state = ensureState()
  if (state.current === null) return
  state.current = null
  for (const listener of [...state.listeners]) listener()
}

// 调试 / 原生入口（顶部菜单）用。
;(window as unknown as { __wexoraPage?: unknown }).__wexoraPage = {
  open: openPage,
  close: closePage,
  get: getPage,
}
