/**
 * 右侧面板状态（对齐 0.2.3 的 `sidebar-right`）。
 *
 * 面板采用「标签页」模型：
 *   - `guide`（开始）：指南页，列出工作区文件 / 新建终端 / 浏览器 / 更多工具；
 *   - `files`（工作区文件）：会话工作区文件列表，点击 → 预览；
 *   - `preview`（预览）：文档预览（复用 `FilePreview`）。
 *
 * 状态挂在 window 上、全局唯一（与 `preview/store` 同策略，避免动态 import 拆包后
 * 多实例）。文件链接 / 产出文件经 `workspaces.openPath` 的补丁打开预览标签页。
 *
 * `fullscreen` 也在这里（而不是 RightPanel 的局部 state）：会话头右上角的
 * 「面板控制组」（见 chat/chrome-components.tsx）要能切换全屏，必须与面板共享
 * 同一份状态。
 */

import { setFocusMode } from '@/features/layout/focus-mode'
import { previewT } from './locales'

export type RightTabKind =
  | 'guide'
  | 'files'
  | 'preview'
  | 'deliverables'
  | 'terminal'
  | 'browser'
  | 'tools'
  | 'bot'
  | 'room'
  | 'chat'
  | 'outline'
  | 'changes'

export interface RightTab {
  id: string
  kind: RightTabKind
  /** 标签标题。 */
  title: string
  /** 变更审阅标签：指定回合号（不传则由页内默认最新轮）。 */
  turn?: number
  /** 预览标签：文件路径。 */
  path?: string
  /** 预览标签：会话 id（解析相对路径）。 */
  sessionId?: string
  /** 预览标签：内存 HTML 内容（代码块 / 富媒体沙箱预览，不落盘）。 */
  inlineHtml?: string
  /** 浏览器标签：当前 URL。 */
  url?: string
  /** bot 标签：bot id。 */
  botId?: string
  /** 群聊标签：room id。 */
  roomId?: string
}

type Listener = () => void

interface RightPanelState {
  open: boolean
  /** 全屏（铺满对话区）；由会话头 / 面板头的全屏按钮切换。 */
  fullscreen: boolean
  tabs: RightTab[]
  activeId: string | null
  /** 当前会话 id：面板的「开始」指南 / 交付物页在没有显式 sessionId 时用它。 */
  sessionId: string | undefined
  /**
   * P3-5：分屏。开启后右栏并排渲染两个标签（主 + 次），
   * 例如左边文件预览、右边终端。
   */
  split: boolean
  secondaryId: string | null
  listeners: Set<Listener>
}

const globalRef = window as unknown as { __wexoraRightPanelState?: RightPanelState }

function ensureState(): RightPanelState {
  if (globalRef.__wexoraRightPanelState === undefined) {
    globalRef.__wexoraRightPanelState = {
      open: false,
      fullscreen: false,
      tabs: [],
      activeId: null,
      sessionId: undefined,
      split: false,
      secondaryId: null,
      listeners: new Set<Listener>(),
    }
  }
  return globalRef.__wexoraRightPanelState
}

/** 记录当前会话 id（插件在会话切换 / 打开文件时写入）。 */
export function setCurrentSession(sessionId: string | undefined): void {
  const state = ensureState()
  if (state.sessionId === sessionId) return
  state.sessionId = sessionId
  // 指南页 / 交付物页按 sessionId 取数，会话变了要重渲染。
  emit()
}

/** 当前会话 id。 */
export function getCurrentSession(): string | undefined {
  return ensureState().sessionId
}

interface Snapshot {
  open: boolean
  fullscreen: boolean
  tabs: RightTab[]
  activeId: string | null
  /** P3-5：分屏状态（快照的一部分，UI 据此渲染两栏）。 */
  split: boolean
  secondaryId: string | null
}

let snapshot: Snapshot = { open: false, fullscreen: false, tabs: [], activeId: null, split: false, secondaryId: null }

function emit(): void {
  const state = ensureState()
  // 缓存快照：useSyncExternalStore 要求 getSnapshot 返回稳定引用，否则无限重渲染。
  snapshot = {
    open: state.open,
    fullscreen: state.fullscreen,
    tabs: state.tabs,
    activeId: state.activeId,
    split: state.split,
    secondaryId: state.secondaryId,
  }
  // 停靠：面板打开时给对话列让出宽度（对齐 0.2.3 的右侧停靠列），会话头因此
  // 不被遮挡，右上角控制组始终可点。属性挂在 body 上，避开框架对 frame 的重渲染。
  if (typeof document !== 'undefined') {
    if (state.open) document.body.setAttribute('data-wexora-right-panel-open', '')
    else document.body.removeAttribute('data-wexora-right-panel-open')
  }

  for (const listener of [...state.listeners]) listener()
}

export function getRightPanel(): Snapshot {
  return snapshot
}

export function subscribeRightPanel(listener: Listener): () => void {
  const state = ensureState()
  state.listeners.add(listener)
  return () => {
    state.listeners.delete(listener)
  }
}

export function openRightPanel(): void {
  const state = ensureState()
  if (state.open) return
  state.open = true
  state.fullscreen = false
  // 专注模式会隐藏右栏，打开面板时自动退出，避免「点了没反应」。
  setFocusMode(false)
  ensureGuideTab()
  emit()
}

export function closeRightPanel(): void {
  const state = ensureState()
  const changed = state.open || state.fullscreen || state.split
  // 关闭面板时一并退出全屏 / 分屏临时态，重开时保持干净的停靠布局。
  state.open = false
  state.fullscreen = false
  state.split = false
  state.secondaryId = null
  if (changed) emit()
}

export function toggleRightPanel(): void {
  if (ensureState().open) closeRightPanel()
  else openRightPanel()
}

/** 设置全屏（铺满对话区）。 */
export function setFullscreen(value: boolean): void {
  const state = ensureState()
  if (state.fullscreen === value) return
  state.fullscreen = value
  emit()
}

/** 切换全屏。 */
export function toggleFullscreen(): void {
  setFullscreen(!ensureState().fullscreen)
}

/**
 * P3-5：切换分屏。
 *
 * 开启时把「当前激活标签」作为主栏，另一个标签（优先非 guide）作为次栏。
 * 只有一个标签时自动补一个「工作区文件」标签作为次栏，保持当前主标签不变，
 * 保证面板头的「分屏」按钮在任意标签下点击都立即生效。
 */
export function toggleSplit(): void {
  const state = ensureState()
  if (state.split) {
    state.split = false
    state.secondaryId = null
    emit()
    return
  }
  state.open = true
  let primary: string | null = state.tabs.find((tab) => tab.id === state.activeId)?.id ?? state.tabs[0]?.id ?? null
  if (primary === null) {
    ensureGuideTab()
    primary = state.activeId
  }
  const secondaryTab =
    state.tabs.find((tab) => tab.id !== primary && tab.kind !== 'guide') ??
    state.tabs.find((tab) => tab.id !== primary)
  let secondary = secondaryTab?.id ?? null
  if (secondary === null) {
    const existingFiles = state.tabs.find((tab) => tab.kind === 'files')
    if (existingFiles !== undefined && existingFiles.id !== primary) {
      secondary = existingFiles.id
    } else {
      const tab: RightTab = {
        id: existingFiles !== undefined ? `files:${Date.now()}` : 'files',
        kind: 'files',
        title: previewT('tabFiles'),
        sessionId: state.sessionId,
      }
      state.tabs.push(tab)
      secondary = tab.id
    }
  }
  state.split = true
  state.secondaryId = secondary
  emit()
}

/** 设置次栏标签（分屏时点另一个标签）。 */
export function setSecondaryTab(id: string): void {
  const state = ensureState()
  if (!state.split) return
  if (state.tabs.some((tab) => tab.id === id)) {
    if (state.activeId === id) {
      // 与主栏相同则交换，避免两栏渲染同一个标签。
      if (state.secondaryId !== null && state.secondaryId !== id) state.activeId = state.secondaryId
      else return
    }
    state.secondaryId = id
    emit()
  }
}

export function getSplitState(): { split: boolean; secondaryId: string | null } {
  const state = ensureState()
  return { split: state.split, secondaryId: state.secondaryId }
}

function ensureGuideTab(): void {
  const state = ensureState()
  const guide = state.tabs.find((tab) => tab.kind === 'guide')
  if (guide === undefined) {
    state.tabs.unshift({ id: 'guide', kind: 'guide', title: previewT('tabStart') })
    state.activeId = 'guide'
  } else {
    state.activeId = guide.id
  }
}

function activate(tab: RightTab): void {
  const state = ensureState()
  state.activeId = tab.id
  state.open = true
  emit()
}

/** 打开「工作区文件」页。 */
export function openFilesTab(sessionId?: string): void {
  const state = ensureState()
  const existing = state.tabs.find((tab) => tab.kind === 'files')
  if (existing !== undefined) {
    if (sessionId !== undefined) existing.sessionId = sessionId
    activate(existing)
    return
  }
  const tab: RightTab = { id: 'files', kind: 'files', title: previewT('tabFiles'), sessionId: sessionId ?? state.sessionId }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开「交付物」页（本会话产出的文件汇总）。 */
export function openDeliverablesTab(sessionId?: string): void {
  const state = ensureState()
  const existing = state.tabs.find((tab) => tab.kind === 'deliverables')
  if (existing !== undefined) {
    if (sessionId !== undefined) existing.sessionId = sessionId
    activate(existing)
    return
  }
  const tab: RightTab = { id: 'deliverables', kind: 'deliverables', title: previewT('tabDeliverables'), sessionId: sessionId ?? state.sessionId }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开「对话大纲」页（提问时间线 + Todo 进度 + 交付物汇总）。 */
export function openOutlineTab(sessionId?: string): void {
  const state = ensureState()
  const resolved = sessionId ?? state.sessionId
  const existing = state.tabs.find((tab) => tab.kind === 'outline')
  if (existing !== undefined) {
    existing.sessionId = resolved
    activate(existing)
    return
  }
  const tab: RightTab = { id: 'outline', kind: 'outline', title: previewT('tabOutline'), sessionId: resolved }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开「变更审阅」页（可选指定定位的回合）。 */
export function openChangesTab(sessionId?: string, turn?: number): void {
  const state = ensureState()
  const resolved = sessionId ?? state.sessionId
  const existing = state.tabs.find((tab) => tab.kind === 'changes')
  if (existing !== undefined) {
    existing.sessionId = resolved
    if (turn !== undefined) existing.turn = turn
    activate(existing)
    return
  }
  const tab: RightTab = {
    id: 'changes',
    kind: 'changes',
    title: previewT('tabChanges'),
    sessionId: resolved,
    ...(turn !== undefined ? { turn } : {}),
  }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开一个文件预览标签页（已存在同路径则复用并前置）。 */
export function openPreviewTab(path: string, sessionId?: string, title?: string): void {
  const state = ensureState()
  const existing = state.tabs.find((tab) => tab.kind === 'preview' && tab.path === path)
  if (existing !== undefined) {
    // U-12：跨会话打开同路径文件时同步 sessionId，避免沿用旧会话 cwd 解析相对资源。
    if (sessionId !== undefined) existing.sessionId = sessionId
    activate(existing)
    return
  }
  const tab: RightTab = {
    id: `preview:${path}`,
    kind: 'preview',
    title: title ?? baseName(path),
    path,
    sessionId,
  }
  state.tabs.push(tab)
  activate(tab)
}

/** 在右栏预览标签里沙箱打开一段内存 HTML（代码块 HTML / Mermaid / SVG 预览）。 */
export function openHtmlPreviewTab(html: string, title = 'HTML 预览', sessionId?: string): void {
  const state = ensureState()
  const existing = state.tabs.find((tab) => tab.id === 'preview:inline-html')
  if (existing !== undefined) {
    existing.inlineHtml = html
    existing.title = title
    if (sessionId !== undefined) existing.sessionId = sessionId
    activate(existing)
    return
  }
  const tab: RightTab = {
    id: 'preview:inline-html',
    kind: 'preview',
    title,
    inlineHtml: html,
    sessionId: sessionId ?? state.sessionId,
  }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开「侧边支线聊天」标签页（绑定独立 sideSessionId，主对话不受影响）。 */
export function openSideChatTab(sideSessionId: string, title?: string): void {
  const state = ensureState()
  const id = `side-chat:${sideSessionId}`
  const existing = state.tabs.find((tab) => tab.id === id)
  if (existing !== undefined) {
    if (title !== undefined) existing.title = title
    activate(existing)
    return
  }
  const tab: RightTab = { id, kind: 'chat', title: title ?? '支线聊天', sessionId: sideSessionId }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开「终端」页（会话工作区内执行命令）。 */
export function openTerminalTab(sessionId?: string): void {
  const state = ensureState()
  const existing = state.tabs.find((tab) => tab.kind === 'terminal')
  if (existing !== undefined) {
    if (sessionId !== undefined) existing.sessionId = sessionId
    activate(existing)
    return
  }
  const tab: RightTab = { id: 'terminal', kind: 'terminal', title: previewT('tabTerminal'), sessionId: sessionId ?? state.sessionId }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开「浏览器」页（面板内嵌网页）。 */
export function openBrowserTab(url?: string): void {
  const state = ensureState()
  const existing = state.tabs.find((tab) => tab.kind === 'browser')
  if (existing !== undefined) {
    if (url !== undefined) existing.url = url
    activate(existing)
    return
  }
  const tab: RightTab = { id: 'browser', kind: 'browser', title: previewT('tabBrowser'), url }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开「更多工具」页（入口汇总）。 */
export function openToolsTab(): void {  const state = ensureState()
  const existing = state.tabs.find((tab) => tab.kind === 'tools')
  if (existing !== undefined) {
    activate(existing)
    return
  }
  const tab: RightTab = { id: 'tools', kind: 'tools', title: previewT('tabTools') }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开 bot 的 Home 面板（右栏「bot」标签）。 */
export function openBotTab(botId: string, title?: string): void {
  const state = ensureState()
  const id = `bot:${botId}`
  const existing = state.tabs.find((tab) => tab.id === id)
  if (existing !== undefined) {
    if (title !== undefined) existing.title = title
    activate(existing)
    return
  }
  const tab: RightTab = { id, kind: 'bot', title: title ?? 'Bot', botId }
  state.tabs.push(tab)
  activate(tab)
}

/** 打开群聊房间标签。 */
export function openRoomTab(roomId: string, title?: string): void {
  const state = ensureState()
  const id = `room:${roomId}`
  const existing = state.tabs.find((tab) => tab.id === id)
  if (existing !== undefined) {
    if (title !== undefined) existing.title = title
    activate(existing)
    return
  }
  const tab: RightTab = { id, kind: 'room', title: title ?? '群聊', roomId }
  state.tabs.push(tab)
  activate(tab)
}

export function closeTab(id: string): void {
  const state = ensureState()
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return
  state.tabs.splice(index, 1)
  if (state.activeId === id) {
    const next = state.tabs[index] ?? state.tabs[index - 1] ?? state.tabs[0]
    state.activeId = next?.id ?? null
  }
  // U-12：关掉次栏（或导致 activeId 失效/两栏同标签）时退出分屏，绝不回落渲染 GuideTab 顶替。
  const hasId = (tid: string | null): boolean => tid !== null && state.tabs.some((tab) => tab.id === tid)
  if (state.split && (!hasId(state.secondaryId) || !hasId(state.activeId) || state.activeId === state.secondaryId)) {
    state.split = false
    state.secondaryId = null
  }
  emit()
}

export function setActiveTab(id: string): void {
  const state = ensureState()
  if (state.tabs.some((tab) => tab.id === id)) {
    if (state.split && state.secondaryId === id) {
      // 点次栏标签：若它与当前主栏不同则交换主副，避免同一标签同时占两栏。
      const prevActive = state.activeId
      state.activeId = id
      state.secondaryId = prevActive !== null && prevActive !== id ? prevActive : null
      if (state.secondaryId === null) {
        state.split = false
      }
    } else {
      state.activeId = id
    }
    emit()
  }
}

/** U-12：拖拽标签排序（把 draggedId 移到 targetId 的位置）。 */
export function moveTab(draggedId: string, targetId: string): void {
  const state = ensureState()
  if (draggedId === targetId) return
  const from = state.tabs.findIndex((tab) => tab.id === draggedId)
  const to = state.tabs.findIndex((tab) => tab.id === targetId)
  if (from < 0 || to < 0) return
  const next = state.tabs.slice()
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  state.tabs = next
  emit()
}

/**
 * U-12：拖拽到分屏区域。
 * 指定 targetId 时以 targetId 为主栏、draggedId 为次栏开启分屏；否则以 draggedId 为主栏另选一个次栏。
 */
export function splitWithTab(draggedId: string, targetId?: string): void {
  const state = ensureState()
  const dragged = state.tabs.find((tab) => tab.id === draggedId)
  if (dragged === undefined) return
  if (targetId !== undefined && targetId !== draggedId && state.tabs.some((tab) => tab.id === targetId)) {
    state.activeId = targetId
    state.secondaryId = draggedId
    state.split = true
    emit()
    return
  }
  state.activeId = draggedId
  const secondary = state.tabs.find((tab) => tab.id !== draggedId && tab.kind !== 'guide') ?? state.tabs.find((tab) => tab.id !== draggedId)
  if (secondary === undefined) {
    state.split = false
    state.secondaryId = null
  } else {
    state.split = true
    state.secondaryId = secondary.id
  }
  emit()
}

/** 当前激活标签。 */
export function getActiveTab(): RightTab | null {
  const state = ensureState()
  return state.tabs.find((tab) => tab.id === state.activeId) ?? null
}

function baseName(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}

/** 供注入脚本 / 顶部菜单使用。 */
;(window as unknown as { __wexoraRightPanel?: unknown }).__wexoraRightPanel = {
  open: openRightPanel,
  close: closeRightPanel,
  toggle: toggleRightPanel,
  setFullscreen,
  toggleFullscreen,
  toggleSplit,
  openFiles: openFilesTab,
  openPreview: openPreviewTab,
  openDeliverables: openDeliverablesTab,
  openTerminal: openTerminalTab,
  openBrowser: openBrowserTab,
  openTools: openToolsTab,
  openBot: openBotTab,
  openRoom: openRoomTab,
  closeTab,
  moveTab,
  splitWithTab,
  setCurrentSession,
  getCurrentSession,
  // 供会话头入口反映开合态（`chrome-components.tsx` 的 HeaderUtilities）。
  getSnapshot: getRightPanel,
  subscribe: subscribeRightPanel,
}